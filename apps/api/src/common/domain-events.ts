import type { Kysely } from 'kysely';
import type { DB } from '../database/schema';

/**
 * Write a domain event to the outbox in the caller's transaction. A
 * dispatcher (webhooks, the future MES link, finance postings in Phase 4)
 * reads unpublished rows; writing them here keeps the event and the change
 * in one commit.
 */
export async function emitEvent(
  trx: Kysely<DB>,
  e: {
    companyId: string;
    type: string;
    aggregateType: string;
    aggregateId: string;
    payload: Record<string, unknown>;
  },
) {
  await trx
    .insertInto('domain_events')
    .values({
      company_id: e.companyId,
      event_type: e.type,
      aggregate_type: e.aggregateType,
      aggregate_id: e.aggregateId,
      payload: JSON.stringify(e.payload),
    })
    .execute();
}
