import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  metadata?: Record<string, unknown>;
  /** Overrides the company from the request context. */
  companyId?: string | null;
}

export interface AuditQuery {
  companyId?: string;
  entityType?: string;
  entityId?: string;
  actorId?: string;
  action?: string;
  from?: Date;
  to?: Date;
  limit: number;
  beforeId?: string;
}

/**
 * Writes the append-only audit trail. Always pass the transaction that makes
 * the business change, so the change and its audit row commit together.
 */
@Injectable()
export class AuditService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async record(executor: Kysely<DB>, ctx: RequestContext | null, entry: AuditEntry): Promise<void> {
    await executor
      .insertInto('audit_log')
      .values({
        actor_id: ctx?.user?.id ?? null,
        actor_type: ctx?.user ? (ctx.actorType ?? 'user') : 'system',
        company_id: entry.companyId !== undefined ? entry.companyId : (ctx?.companyId ?? null),
        action: entry.action,
        entity_type: entry.entityType,
        entity_id: entry.entityId,
        before: entry.before === undefined ? null : JSON.stringify(entry.before),
        after: entry.after === undefined ? null : JSON.stringify(entry.after),
        metadata: JSON.stringify(entry.metadata ?? {}),
        request_id: ctx?.requestId ?? null,
      })
      .execute();
  }

  /** Keyset-paginated query, newest first. */
  async query(q: AuditQuery) {
    let query = this.db
      .selectFrom('audit_log')
      .leftJoin('users', 'users.id', 'audit_log.actor_id')
      .select([
        'audit_log.id',
        'audit_log.occurred_at',
        'audit_log.actor_id',
        'audit_log.actor_type',
        'users.display_name as actor_name',
        'audit_log.company_id',
        'audit_log.action',
        'audit_log.entity_type',
        'audit_log.entity_id',
        'audit_log.before',
        'audit_log.after',
        'audit_log.metadata',
        'audit_log.request_id',
      ])
      .orderBy('audit_log.id', 'desc')
      .limit(q.limit);
    if (q.companyId) query = query.where('audit_log.company_id', '=', q.companyId);
    if (q.entityType) query = query.where('audit_log.entity_type', '=', q.entityType);
    if (q.entityId) query = query.where('audit_log.entity_id', '=', q.entityId);
    if (q.actorId) query = query.where('audit_log.actor_id', '=', q.actorId);
    if (q.action) query = query.where('audit_log.action', '=', q.action);
    if (q.from) query = query.where('audit_log.occurred_at', '>=', q.from);
    if (q.to) query = query.where('audit_log.occurred_at', '<', q.to);
    if (q.beforeId) query = query.where('audit_log.id', '<', q.beforeId);
    return query.execute();
  }
}

/**
 * Returns only the fields that changed, for compact before/after records.
 */
export function diff<T extends Record<string, unknown>>(before: T, after: Partial<T>) {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const key of Object.keys(after)) {
    const prev = before[key];
    const next = after[key];
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      b[key] = prev;
      a[key] = next;
    }
  }
  return { before: b, after: a, changed: Object.keys(a).length > 0 };
}
