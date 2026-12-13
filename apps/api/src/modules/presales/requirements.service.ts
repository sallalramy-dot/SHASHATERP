import {
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

/** What a requirements record belongs to: a deal, or (history) an opportunity. */
export interface RequirementsSubject {
  kind: 'deal' | 'opportunity';
  id: string;
}

const READ = ['crm.opportunities.read', 'sales.quotations.read'];
const MANAGE = ['crm.opportunities.manage', 'sales.quotations.manage'];

/**
 * The requirements record of a deal: what the customer needs, in a
 * structured form a quotation (or later an assistant drafting one) can be
 * built from. A person confirms it; a change after confirming makes it a
 * draft again. Drafts written by an assistant are marked as such and can
 * only be confirmed by a person.
 *
 * Opportunities are retired (CRM-3): the records made on them stay readable
 * as history, and the ones whose opportunity belongs to a deal moved to it.
 */
@Injectable()
export class RequirementsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  private allow(ctx: RequestContext, perms: string[]) {
    if (!perms.some((p) => ctx.permissions?.has(p)))
      throw new ForbiddenException('You may not do this');
  }

  private async subject(ctx: RequestContext, s: RequirementsSubject, write = false) {
    this.allow(ctx, write ? MANAGE : READ);
    if (s.kind === 'opportunity') {
      const o = await this.db
        .selectFrom('opportunities')
        .select(['id', 'number'])
        .where('id', '=', s.id)
        .where('company_id', '=', ctx.companyId!)
        .executeTakeFirst();
      if (!o) throw new NotFoundException('Opportunity not found');
      if (write)
        throw new GoneException(
          'Opportunities are kept as read-only history: record the requirements on the deal.',
        );
      return o;
    }
    const t = await this.db
      .selectFrom('tenders')
      .select(['id', 'deal_no as number'])
      .where('id', '=', s.id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!t) throw new NotFoundException('Deal not found');
    return t;
  }

  private column(s: RequirementsSubject) {
    return s.kind === 'deal' ? ('tender_id' as const) : ('opportunity_id' as const);
  }

  async get(ctx: RequestContext, subject: RequirementsSubject) {
    await this.subject(ctx, subject);
    const r = await this.db
      .selectFrom('requirements as r')
      .innerJoin('users as u', 'u.id', 'r.updated_by')
      .leftJoin('users as c', 'c.id', 'r.confirmed_by')
      .select([
        'r.id',
        'r.opportunity_id',
        'r.tender_id',
        'r.data',
        'r.status',
        'r.source',
        'r.version',
        'r.updated_at',
        'r.confirmed_at',
        'u.display_name as updated_by_name',
        'c.display_name as confirmed_by_name',
      ])
      .where(`r.${this.column(subject)}`, '=', subject.id)
      .where('r.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    // Nothing recorded yet: an empty draft at version 0.
    return (
      r ?? {
        id: null,
        opportunity_id: subject.kind === 'opportunity' ? subject.id : null,
        tender_id: subject.kind === 'deal' ? subject.id : null,
        data: {},
        status: 'draft' as const,
        source: 'person' as const,
        version: 0,
        updated_at: null,
        confirmed_at: null,
        updated_by_name: null,
        confirmed_by_name: null,
      }
    );
  }

  /** Create or replace the requirements. `version` is the one that was loaded (0 when new). */
  async save(
    ctx: RequestContext,
    subject: RequirementsSubject,
    input: { version: number; data: Record<string, unknown> },
  ) {
    await this.subject(ctx, subject, true);
    const dealId = subject.id;
    const source = ctx.actorType === 'assistant' ? 'assistant' : 'person';
    return this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('requirements')
        .select(['id', 'version', 'status'])
        .where('tender_id', '=', dealId)
        .forUpdate()
        .executeTakeFirst();
      if ((current?.version ?? 0) !== input.version)
        throw new ConflictException(
          'Someone else saved these requirements after you opened them. Reload to see their changes.',
        );
      const row = current
        ? await trx
            .updateTable('requirements')
            .set((eb) => ({
              data: JSON.stringify(input.data),
              status: 'draft',
              source,
              confirmed_by: null,
              confirmed_at: null,
              version: eb('version', '+', 1),
              updated_by: ctx.user!.id,
              updated_at: new Date(),
            }))
            .where('id', '=', current.id)
            .returning(['id', 'version', 'status'])
            .executeTakeFirstOrThrow()
        : await trx
            .insertInto('requirements')
            .values({
              company_id: ctx.companyId!,
              tender_id: dealId,
              data: JSON.stringify(input.data),
              source,
              updated_by: ctx.user!.id,
            })
            .returning(['id', 'version', 'status'])
            .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: current ? 'requirements.updated' : 'requirements.created',
        entityType: 'tender',
        entityId: dealId,
        before: current ? { version: current.version, status: current.status } : undefined,
        after: { version: row.version, status: row.status, source },
      });
      return row;
    });
  }

  async confirm(ctx: RequestContext, subject: RequirementsSubject, version: number) {
    if (ctx.actorType === 'assistant')
      throw new ForbiddenException('Requirements are confirmed by a person');
    await this.subject(ctx, subject, true);
    const dealId = subject.id;
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('requirements')
        .set({ status: 'confirmed', confirmed_by: ctx.user!.id, confirmed_at: new Date() })
        .where('tender_id', '=', dealId)
        .where('company_id', '=', ctx.companyId!)
        .where('version', '=', version)
        .returning(['id', 'version', 'status'])
        .executeTakeFirst();
      if (!row) throw new ConflictException('The requirements changed; reload before confirming.');
      await this.audit.record(trx, ctx, {
        action: 'requirements.confirmed',
        entityType: 'tender',
        entityId: dealId,
        after: { version },
      });
      return row;
    });
  }
}
