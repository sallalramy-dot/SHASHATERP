import { sql, type Kysely } from 'kysely';
import type { DB, DealStage } from '../../database/schema';

/** Something happened on a deal: its 1-year expiry clock restarts. */
export async function touchDeals(
  trx: Kysely<DB>,
  ref: { tenderId?: string | null; opportunityId?: string | null },
) {
  const now = new Date();
  if (ref.tenderId)
    await trx
      .updateTable('tenders')
      .set({ last_activity_at: now, expiry_warned_at: null })
      .where('id', '=', ref.tenderId)
      .execute();
  if (ref.opportunityId)
    await trx
      .updateTable('tenders')
      .set({ last_activity_at: now, expiry_warned_at: null })
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('tender_bids')
          .select('tender_id')
          .where('opportunity_id', '=', ref.opportunityId!),
      )
      .execute();
}

/**
 * A new deal for a quotation made outside any deal (a direct quote to one
 * customer). The deal ID comes from the deal counter.
 */
export async function newDeal(
  trx: Kysely<DB>,
  sequences: { nextDealNo(executor: Kysely<DB>, companyId: string): Promise<number> },
  input: {
    companyId: string;
    userId: string;
    title: string;
    endClient?: string | null;
    projectRef?: string | null;
    salesStage?: DealStage;
  },
) {
  const dealNo = await sequences.nextDealNo(trx, input.companyId);
  return trx
    .insertInto('tenders')
    .values({
      company_id: input.companyId,
      number: String(dealNo),
      deal_no: String(dealNo),
      title: input.title,
      end_client: input.endClient ?? null,
      project_ref: input.projectRef ?? null,
      sales_stage: input.salesStage ?? 'presales',
      probability: STAGE_CHANCE[input.salesStage ?? 'presales'],
      created_by: input.userId,
    })
    .returning(['id', 'deal_no', 'status'])
    .executeTakeFirstOrThrow();
}

const STAGE_CHANCE: Record<DealStage, number> = {
  new: 10,
  presales: 20,
  quoted: 40,
  negotiation: 60,
  on_hold: 10,
};

/**
 * Number of the next quotation under a deal: SHA-QT-YY-DEAL-NN, NN counting
 * the deal's quotes so far (archived ones included) from 01.
 */
export async function nextQuoteNumber(
  trx: Kysely<DB>,
  deal: { id: string; deal_no: string },
  year: number,
) {
  const used = await trx
    .selectFrom('quotations')
    .select('number')
    .distinct()
    .where('tender_id', '=', deal.id)
    .execute();
  const bids = await trx
    .selectFrom('tender_bids')
    .select(['quote_number', 'legacy_quote_number'])
    .where('tender_id', '=', deal.id)
    .execute();
  const numbers = new Set([
    ...used.map((u) => u.number),
    ...bids.flatMap((b) => [b.quote_number, b.legacy_quote_number]).filter((x): x is string => !!x),
  ]);
  const yy = String(year % 100).padStart(2, '0');
  for (let n = numbers.size + 1; ; n++) {
    const candidate = `SHA-QT-${yy}-${deal.deal_no}-${String(n).padStart(2, '0')}`;
    if (!numbers.has(candidate)) {
      const clash = await trx
        .selectFrom('quotations')
        .select('id')
        .where('number', '=', candidate)
        .executeTakeFirst();
      if (!clash) return candidate;
    }
  }
}

/** A quote under the deal went out: an early-stage deal moves to quoted. */
export async function markDealQuoted(trx: Kysely<DB>, tenderId: string) {
  await trx
    .updateTable('tenders')
    // A chance the salesperson set higher is kept (G13).
    .set({
      sales_stage: 'quoted',
      probability: sql<number>`GREATEST(probability, ${STAGE_CHANCE.quoted})`,
      updated_at: new Date(),
    })
    .where('id', '=', tenderId)
    .where('status', '=', 'open')
    .where('sales_stage', 'in', ['new', 'presales'])
    .execute();
  await touchDeals(trx, { tenderId });
}

/** Keep the quote's bid value at its lowest option (the safer forecast). */
export async function syncQuoteBid(
  trx: Kysely<DB>,
  q: { tender_id: string | null; number: string; currency: string },
  value: string | null,
) {
  if (!q.tender_id) return;
  await trx
    .updateTable('tender_bids')
    .set({ value, currency: q.currency })
    .where('tender_id', '=', q.tender_id)
    .where('quote_number', '=', q.number)
    .execute();
}

/**
 * The project reference of a deal: SHA-YY-DEAL (Rami, 2026-12-04), e.g.
 * SHA-26-735. YY is the year the deal opened: the year of its first quote
 * number for a deal made from archived quotes (SHA-QT-25-547 → SHA-25-547),
 * else the year the deal was created (Dubai time). Use with the tenders
 * table aliased as `t`.
 */
export const DEAL_REF = sql<string>`'SHA-' || COALESCE(
  (SELECT min(substring(n FROM '^SHA-QT-(\\d\\d)-'))
     FROM tender_bids b
     CROSS JOIN LATERAL (VALUES (b.quote_number), (b.legacy_quote_number)) v(n)
    WHERE b.tender_id = t.id
      AND n ~ ('^SHA-QT-\\d\\d-' || t.deal_no || '(-|$)')),
  to_char(t.created_at AT TIME ZONE 'Asia/Dubai', 'YY')) || '-' || t.deal_no`;
