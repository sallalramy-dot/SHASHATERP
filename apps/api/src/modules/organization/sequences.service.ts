import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

export function yearIn(timezone: string, at = new Date()): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone, year: 'numeric' }).format(at),
  );
}

export function formatNumber(
  prefix: string,
  value: number,
  padding: number,
  year: number | null,
  yearDigits = 4,
  deal?: string | number | null,
): string {
  const n = String(value).padStart(padding, '0');
  const d = deal === null || deal === undefined || deal === '' ? '' : `${deal}-`;
  if (!year) return `${prefix}-${d}${n}`;
  const y = yearDigits === 2 ? String(year % 100).padStart(2, '0') : String(year);
  return `${prefix}-${y}-${d}${n}`;
}

/**
 * The deal ID a document belongs to, found from what it was made from:
 * a quotation, a sales order (its quotation), a project (its sales order) or
 * an invoice (its sales order or project). Null when it has no deal.
 */
export async function dealNoFor(
  executor: Kysely<DB>,
  ref: { quotationId?: string | null; salesOrderId?: string | null; projectId?: string | null },
): Promise<string | null> {
  let salesOrderId = ref.salesOrderId ?? null;
  if (!salesOrderId && ref.projectId) {
    const p = await executor
      .selectFrom('projects as p')
      .leftJoin('tenders as t', 't.id', 'p.tender_id')
      .select(['p.sales_order_id', 't.deal_no'])
      .where('p.id', '=', ref.projectId)
      .executeTakeFirst();
    if (p?.deal_no) return String(p.deal_no);
    salesOrderId = p?.sales_order_id ?? null;
  }
  let quotationId = ref.quotationId ?? null;
  if (!quotationId && salesOrderId) {
    const so = await executor
      .selectFrom('sales_orders')
      .select('quotation_id')
      .where('id', '=', salesOrderId)
      .executeTakeFirst();
    quotationId = so?.quotation_id ?? null;
  }
  if (!quotationId) return null;
  const row = await executor
    .selectFrom('quotations as q')
    .innerJoin('tenders as t', 't.id', 'q.tender_id')
    .select('t.deal_no')
    .where('q.id', '=', quotationId)
    .executeTakeFirst();
  return row ? String(row.deal_no) : null;
}

/**
 * Document numbering per company and document type, e.g. QT-2026-000001.
 * The year follows the company's time zone (Asia/Dubai by default).
 *
 * `show_year` puts the year in the number; `reset_yearly` restarts the
 * counter each year. They are independent: SHASHAT's quotations show the
 * year but keep one running number (SHA-QT-25-571, then SHA-QT-26-572 …).
 */
@Injectable()
export class SequencesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  /**
   * Allocate the next number. Call inside the transaction that creates the
   * document: the row lock serializes concurrent callers, and a rollback
   * returns the number.
   */
  async next(
    executor: Kysely<DB>,
    companyId: string,
    documentType: string,
    at = new Date(),
    deal?: string | number | null,
  ): Promise<string> {
    const company = await executor
      .selectFrom('companies')
      .select('timezone')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const year = yearIn(company.timezone, at);
    const row = await executor
      .updateTable('document_sequences')
      .set({
        next_value: sql`CASE WHEN reset_yearly AND current_year IS DISTINCT FROM ${year} THEN 2 ELSE next_value + 1 END`,
        current_year: year,
        updated_at: new Date(),
      })
      .where('company_id', '=', companyId)
      .where('document_type', '=', documentType)
      .returning([
        'prefix',
        'padding',
        'show_year',
        'year_digits',
        sql<string>`next_value - 1`.as('allocated'),
      ])
      .executeTakeFirst();
    if (!row) throw new NotFoundException(`No numbering configured for '${documentType}'`);
    return formatNumber(
      row.prefix,
      Number(row.allocated),
      row.padding,
      row.show_year ? year : null,
      row.year_digits,
      deal,
    );
  }

  /**
   * A number for a document issued on a given date (Rami, 2026-12-04: the
   * year in a number is the year the document was issued). This year's
   * documents take the running counter; one issued in an earlier year (a
   * record carried over from before the ERP) takes the next free number of
   * that year, found among the documents already numbered in it, so this
   * year's counter is not touched.
   */
  async issuedOn(
    executor: Kysely<DB>,
    companyId: string,
    documentType: 'sales_order' | 'receipt_voucher' | 'payment_voucher',
    date: string,
    deal?: string | number | null,
  ): Promise<string> {
    const company = await executor
      .selectFrom('companies')
      .select('timezone')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const year = Number(date.slice(0, 4));
    if (year >= yearIn(company.timezone))
      return this.next(executor, companyId, documentType, new Date(), deal);
    const seq = await executor
      .selectFrom('document_sequences')
      .select(['prefix', 'padding', 'year_digits'])
      .where('company_id', '=', companyId)
      .where('document_type', '=', documentType)
      .executeTakeFirst();
    if (!seq) throw new NotFoundException(`No numbering configured for '${documentType}'`);
    const head = formatNumber(seq.prefix, 0, 1, year, seq.year_digits).slice(0, -1);
    const taken =
      documentType === 'sales_order'
        ? await executor
            .selectFrom('sales_orders')
            .select('number')
            .where('company_id', '=', companyId)
            .where('number', 'like', `${head}%`)
            .execute()
        : await executor
            .selectFrom('payments')
            .select('number')
            .where('company_id', '=', companyId)
            .where('direction', '=', documentType === 'receipt_voucher' ? 'in' : 'out')
            .where('number', 'like', `${head}%`)
            .execute();
    const last = Math.max(0, ...taken.map((r) => Number(/(\d+)$/.exec(r.number)?.[1] ?? 0)));
    return formatNumber(seq.prefix, last + 1, seq.padding, year, seq.year_digits, deal);
  }

  /** Next deal ID: one counter that never restarts. */
  async nextDealNo(executor: Kysely<DB>, companyId: string): Promise<number> {
    const row = await executor
      .updateTable('document_sequences')
      .set({ next_value: sql`next_value + 1`, updated_at: new Date() })
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'deal')
      .returning(sql<string>`next_value - 1`.as('allocated'))
      .executeTakeFirst();
    if (!row) throw new NotFoundException(`No numbering configured for 'deal'`);
    return Number(row.allocated);
  }

  /** Keep the deal counter past a deal ID taken from an archived quote. */
  async advanceDealPast(executor: Kysely<DB>, companyId: string, dealNo: number) {
    await executor
      .updateTable('document_sequences')
      .set({ next_value: sql`GREATEST(next_value, ${dealNo + 1})`, updated_at: new Date() })
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'deal')
      .execute();
  }

  /**
   * Move a never-restarting counter past a number issued outside the ERP
   * (e.g. a pre-ERP quotation loaded into the archive), so it is not reused.
   */
  async advancePast(
    executor: Kysely<DB>,
    companyId: string,
    documentType: string,
    number: string,
  ): Promise<void> {
    const seq = await executor
      .selectFrom('document_sequences')
      .select(['prefix', 'reset_yearly'])
      .where('company_id', '=', companyId)
      .where('document_type', '=', documentType)
      .executeTakeFirst();
    if (!seq || seq.reset_yearly) return;
    const prefix = seq.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`^${prefix}-(?:\\d{2}-|\\d{4}-)?(\\d+)$`).exec(number);
    if (!m) return;
    const used = Number(m[1]);
    await executor
      .updateTable('document_sequences')
      .set({
        next_value: sql`GREATEST(next_value, ${used + 1})`,
        updated_at: new Date(),
      })
      .where('company_id', '=', companyId)
      .where('document_type', '=', documentType)
      .execute();
    // An archived quote number is also the deal ID made from it.
    if (documentType === 'quotation') await this.advanceDealPast(executor, companyId, used);
  }

  list(companyId: string) {
    return this.db
      .selectFrom('document_sequences')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('document_type')
      .execute();
  }

  /** Create or change a sequence. The counter itself is never reset through the API. */
  async upsert(
    ctx: RequestContext,
    input: {
      documentType: string;
      prefix: string;
      padding: number;
      resetYearly: boolean;
      showYear: boolean;
      yearDigits: 2 | 4;
    },
  ) {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('document_sequences')
        .values({
          company_id: ctx.companyId!,
          document_type: input.documentType,
          prefix: input.prefix,
          padding: input.padding,
          reset_yearly: input.resetYearly,
          show_year: input.showYear,
          year_digits: input.yearDigits,
        })
        .onConflict((oc) =>
          oc.columns(['company_id', 'document_type']).doUpdateSet({
            prefix: input.prefix,
            padding: input.padding,
            reset_yearly: input.resetYearly,
            show_year: input.showYear,
            year_digits: input.yearDigits,
            updated_at: new Date(),
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'sequence.configured',
        entityType: 'document_sequence',
        entityId: row.id,
        after: input,
      });
      return row;
    });
  }
}
