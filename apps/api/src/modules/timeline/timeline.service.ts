import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Permission } from '@shashat/shared';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Records that carry a timeline. The key is the audit trail's entity type, so
 * the timeline can show the record's history next to its comments. Reading
 * the timeline needs the record's own read permission.
 */
export const TIMELINE_ENTITIES = {
  quotation: {
    table: 'quotations',
    label: 'number',
    read: 'sales.quotations.read',
    path: '/quotations',
  },
  sales_order: {
    table: 'sales_orders',
    label: 'number',
    read: 'sales.orders.read',
    path: '/sales-orders',
  },
  opportunity: {
    table: 'opportunities',
    label: 'number',
    read: 'crm.opportunities.read',
    path: '/opportunities',
  },
  customer: { table: 'customers', label: 'name', read: 'crm.customers.read', path: '/customers' },
  supplier: {
    table: 'suppliers',
    label: 'name',
    read: 'procurement.suppliers.read',
    path: '/suppliers',
  },
  purchase_order: {
    table: 'purchase_orders',
    label: 'number',
    read: 'procurement.orders.read',
    path: '/purchase-orders',
  },
  project: { table: 'projects', label: 'code', read: 'projects.read', path: '/projects' },
  customer_invoice: {
    table: 'customer_invoices',
    label: 'number',
    read: 'finance.read',
    path: '/invoices',
  },
  vendor_bill: { table: 'vendor_bills', label: 'number', read: 'finance.read', path: '/bills' },
  product: {
    table: 'products',
    label: 'sku',
    read: 'engineering.products.read',
    path: '/products',
  },
  goods_issue: {
    table: 'goods_issues',
    label: 'number',
    read: 'inventory.stock.read',
    path: '/goods-issues',
  },
  service_ticket: {
    table: 'service_tickets',
    label: 'number',
    read: 'service.read',
    path: '/service-tickets',
  },
} as const satisfies Record<
  string,
  { table: string; label: string; read: Permission; path: string }
>;
export type TimelineEntity = keyof typeof TIMELINE_ENTITIES;

@Injectable()
export class TimelineService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  private async record(ctx: RequestContext, entity: TimelineEntity, id: string) {
    const def = TIMELINE_ENTITIES[entity];
    if (!ctx.permissions?.has(def.read))
      throw new ForbiddenException(`Missing permission: ${def.read}`);
    const row = await this.db
      .selectFrom(def.table)
      .select(sql<string | null>`${sql.ref(def.label)}::text`.as('label'))
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Record not found');
    return { label: row.label ?? '', path: `${def.path}/${id}` };
  }

  /** Comments and history of a record, newest first. */
  async timeline(ctx: RequestContext, entity: TimelineEntity, id: string) {
    await this.record(ctx, entity, id);
    const comments = await this.db
      .selectFrom('record_comments as c')
      .innerJoin('users as u', 'u.id', 'c.author_id')
      .select([
        'c.id',
        'c.body',
        'c.mentions',
        'c.created_at as at',
        'c.author_id',
        'u.display_name as author_name',
      ])
      .where('c.company_id', '=', ctx.companyId!)
      .where('c.entity_type', '=', entity)
      .where('c.entity_id', '=', id)
      .where('c.deleted_at', 'is', null)
      .orderBy('c.created_at', 'desc')
      .limit(300)
      .execute();
    const events = await this.db
      .selectFrom('audit_log as a')
      .leftJoin('users as u', 'u.id', 'a.actor_id')
      .select([
        'a.id',
        'a.action',
        'a.occurred_at as at',
        'a.actor_type',
        'a.metadata',
        'a.after',
        'a.before',
        'u.display_name as actor_name',
      ])
      .where('a.company_id', '=', ctx.companyId!)
      .where('a.entity_type', '=', entity)
      .where('a.entity_id', '=', id)
      // Downloads are in the audit trail but would drown the story of the record.
      .where('a.action', '!=', 'document.downloaded')
      .orderBy('a.occurred_at', 'desc')
      .limit(200)
      .execute();
    const names = await this.names(ctx, [...new Set(comments.flatMap((c) => c.mentions))]);
    return [
      ...comments.map((c) => ({
        kind: 'comment' as const,
        id: c.id,
        at: c.at,
        author_id: c.author_id,
        author_name: c.author_name,
        body: c.body,
        mentions: c.mentions.map((m) => ({ id: m, name: names.get(m) ?? '' })),
        mine: c.author_id === ctx.user!.id,
      })),
      ...events.map((e) => ({
        kind: 'event' as const,
        id: e.id,
        at: e.at,
        action: e.action,
        actor_name: e.actor_name ?? (e.actor_type === 'system' ? 'System' : null),
        step: stepOf(e.after),
        note:
          [detailOf(e.action, e.before, e.after), noteOf(e.after) ?? noteOf(e.metadata)]
            .filter(Boolean)
            .join(' · ') || null,
      })),
    ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  }

  private async names(ctx: RequestContext, ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = await this.db
      .selectFrom('users')
      .select(['id', 'display_name'])
      .where('id', 'in', ids)
      .execute();
    return new Map(rows.map((r) => [r.id, r.display_name]));
  }

  /**
   * Add a comment. Mentioned colleagues must be active users of the company;
   * each gets a notification (in the app and by email) linking to the record.
   */
  async comment(
    ctx: RequestContext,
    input: { entity_type: TimelineEntity; entity_id: string; body: string; mentions?: string[] },
  ) {
    const rec = await this.record(ctx, input.entity_type, input.entity_id);
    const wanted = [...new Set(input.mentions ?? [])];
    const valid = wanted.length
      ? await this.db
          .selectFrom('users as u')
          .select(['u.id'])
          .where('u.id', 'in', wanted)
          .where('u.status', '=', 'active')
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom('user_roles as ur')
                .select('ur.user_id')
                .whereRef('ur.user_id', '=', 'u.id')
                .where((w) =>
                  w.or([w('ur.company_id', '=', ctx.companyId!), w('ur.company_id', 'is', null)]),
                ),
            ),
          )
          .execute()
      : [];
    if (valid.length !== wanted.length)
      throw new BadRequestException('You can only mention colleagues in this company');
    const mentions = valid.map((v) => v.id);
    return this.db.transaction().execute(async (trx) => {
      const c = await trx
        .insertInto('record_comments')
        .values({
          company_id: ctx.companyId!,
          entity_type: input.entity_type,
          entity_id: input.entity_id,
          author_id: ctx.user!.id,
          body: input.body.trim(),
          mentions,
        })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'comment.created',
        entityType: 'record_comment',
        entityId: c.id,
        after: { entity_type: input.entity_type, entity_id: input.entity_id, mentions },
      });
      const others = mentions.filter((m) => m !== ctx.user!.id);
      if (others.length)
        await this.notifications.notify(trx, {
          userIds: others,
          companyId: ctx.companyId!,
          type: 'mention',
          title: `${ctx.user!.displayName} mentioned you on ${rec.label}`,
          body: input.body.trim().slice(0, 500),
          link: rec.path,
          data: { entity_type: input.entity_type, entity_id: input.entity_id, comment_id: c.id },
        });
      return c;
    });
  }

  async removeComment(ctx: RequestContext, id: string) {
    const c = await this.db
      .selectFrom('record_comments')
      .select(['id', 'author_id', 'entity_type', 'entity_id'])
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!c || c.author_id !== ctx.user!.id) throw new NotFoundException('Comment not found');
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('record_comments')
        .set({ deleted_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'comment.deleted',
        entityType: 'record_comment',
        entityId: id,
        before: { entity_type: c.entity_type, entity_id: c.entity_id },
      });
    });
  }
}

/** A short reason or note from an audit entry, when there is one. */
function noteOf(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const m = data as Record<string, unknown>;
  for (const k of ['comment', 'note', 'reason'])
    if (typeof m[k] === 'string' && m[k]) return String(m[k]).slice(0, 300);
  return null;
}
/** What changed, for entries whose action alone says too little (G22). */
function detailOf(action: string, before: unknown, after: unknown): string | null {
  const b = (before && typeof before === 'object' ? before : {}) as Record<string, unknown>;
  const a = (after && typeof after === 'object' ? after : {}) as Record<string, unknown>;
  if (action === 'project.stage_changed' && a.stage !== undefined)
    return `Stage ${b.stage ?? '?'} → ${a.stage}`;
  if (action === 'project.milestone_achieved' && typeof a.milestone === 'string')
    return a.milestone;
  if (action.endsWith('.status_changed') && a.status !== undefined)
    return `${b.status ?? '?'} → ${a.status}`;
  return null;
}
/** The approval step an audit entry is about, when there is one. */
function stepOf(data: unknown): string | null {
  const s = data && typeof data === 'object' ? (data as Record<string, unknown>).step : null;
  return typeof s === 'string' ? s : null;
}
