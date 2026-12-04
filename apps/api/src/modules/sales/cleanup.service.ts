import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { PostingService } from '../finance/posting.service';
import { settleInvoice } from '../finance/settlement';
import { formatNumber, yearIn } from '../organization/sequences.service';

/**
 * Clean-up after the go-live cross-check (Rami, 2026-12-04):
 *
 *  1. Sales orders: numbered SHA-SO-YY-DEAL-NNN with YY the year the order
 *     was issued and NNN running within that year (docs/standards.md). Orders
 *     the go-live run numbered on this year's counter (SO-2026-000007) keep
 *     their running number; earlier years are numbered in date order.
 *  2. Receipts converted at go-live: numbered in the year they were received
 *     (a 2025 receipt is RV-2025-…, not RV-2026-…), in date order.
 *  3. Receipts converted at go-live that pay nothing: applied to the one open
 *     invoice of the same customer for exactly the unapplied amount.
 *  4. Demo data: the demo opening journal is reversed; demo customers (by
 *     code), the demo bank and the demo project are made inactive or
 *     cancelled (nothing is deleted).
 *  5. Converted invoices get a due date on the company's customer terms and
 *     the customer TRN printed on the archived copy.
 *
 * Runs again safely: each step only takes what is not done yet. A dry run
 * does it all in a transaction that is rolled back.
 */

class DryRun extends Error {
  constructor(readonly report: unknown) {
    super('dry run');
  }
}

const GO_LIVE_RECEIPT = '%converted at go-live%';

@Injectable()
export class CleanupService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly posting: PostingService,
  ) {}

  async run(ctx: RequestContext, opts: { dryRun: boolean }) {
    if (!ctx.permissions?.has('migration.load'))
      throw new ForbiddenException('You may not load migrated data');
    const companyId = ctx.companyId!;
    try {
      return await this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtext(${`go-live:${companyId}`}))`.execute(trx);
        const company = await trx
          .selectFrom('companies')
          .select('timezone')
          .where('id', '=', companyId)
          .executeTakeFirstOrThrow();
        const thisYear = yearIn(company.timezone);
        const orders = await this.salesOrders(trx, companyId, thisYear);
        const receipts = await this.receipts(trx, companyId, thisYear);
        const applied = await this.applyReceipts(trx, companyId);
        const demo = await this.demo(trx, ctx);
        const dueDates = await this.dueDates(trx, companyId);
        const report = {
          dry_run: opts.dryRun,
          totals: {
            sales_orders_renumbered: orders.length,
            receipts_renumbered: receipts.length,
            receipts_applied: applied.length,
            demo_journals_reversed: demo.journals.length,
            demo_customers_inactive: demo.customers.length,
            demo_projects_cancelled: demo.projects.length,
            demo_banks_inactive: demo.banks.length,
            invoices_due_dated: dueDates.dated,
            invoices_trn_copied: dueDates.trn,
          },
          sales_orders: orders,
          receipts,
          applied,
          demo,
          due_dates: dueDates,
        };
        if (opts.dryRun) throw new DryRun(report);
        await this.audit.record(trx, ctx, {
          action: 'migration.cleanup',
          entityType: 'company',
          entityId: companyId,
          after: report.totals,
        });
        return report;
      });
    } catch (e) {
      if (e instanceof DryRun) return e.report as Record<string, unknown>;
      throw e;
    }
  }

  /** Give each row its new number in two passes, so no two rows ever share one. */
  private async renumber(
    trx: Kysely<DB>,
    table: 'sales_orders' | 'payments',
    changes: { id: string; to: string }[],
  ) {
    for (const c of changes)
      await trx
        .updateTable(table)
        .set({ number: sql`number || '~' || ${c.id}` })
        .where('id', '=', c.id)
        .execute();
    for (const c of changes)
      await trx.updateTable(table).set({ number: c.to }).where('id', '=', c.id).execute();
  }

  private async salesOrders(trx: Kysely<DB>, companyId: string, thisYear: number) {
    const seq = await trx
      .selectFrom('document_sequences')
      .select(['prefix', 'padding', 'year_digits'])
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'sales_order')
      .executeTakeFirst();
    if (!seq) return [];
    const rows = await trx
      .selectFrom('sales_orders as so')
      .leftJoin('quotations as q', 'q.id', 'so.quotation_id')
      .leftJoin('tenders as t', 't.id', 'q.tender_id')
      .select([
        'so.id',
        'so.number',
        sql<string>`to_char(so.order_date, 'YYYY-MM-DD')`.as('date'),
        't.deal_no',
      ])
      .where('so.company_id', '=', companyId)
      .orderBy('so.order_date')
      .orderBy('so.created_at')
      .execute();
    const changes: { id: string; from: string; to: string }[] = [];
    const fmt = (year: number, n: number, deal: string | null) =>
      formatNumber(seq.prefix, n, seq.padding, year, seq.year_digits, deal);
    const byYear = new Map<number, typeof rows>();
    for (const r of rows) {
      const y = Number(r.date.slice(0, 4));
      byYear.set(y, [...(byYear.get(y) ?? []), r]);
    }
    for (const [year, list] of byYear) {
      const deal = (r: (typeof rows)[number]) => (r.deal_no ? String(r.deal_no) : null);
      if (year >= thisYear) {
        // This year's counter stands: an order on the old pattern keeps its running number.
        for (const r of list) {
          const old = /^SO-\d{4}-0*(\d+)$/.exec(r.number);
          if (!old) continue;
          changes.push({ id: r.id, from: r.number, to: fmt(year, Number(old[1]), deal(r)) });
        }
        continue;
      }
      // An earlier year: numbered in date order, 001 upwards.
      list.forEach((r, i) => {
        const to = fmt(year, i + 1, deal(r));
        if (to !== r.number) changes.push({ id: r.id, from: r.number, to });
      });
    }
    await this.renumber(trx, 'sales_orders', changes);
    return changes.map(({ from, to }) => ({ from, to }));
  }

  private async receipts(trx: Kysely<DB>, companyId: string, thisYear: number) {
    const seq = await trx
      .selectFrom('document_sequences')
      .select(['prefix', 'padding', 'year_digits'])
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'receipt_voucher')
      .executeTakeFirst();
    if (!seq) return [];
    const rows = await trx
      .selectFrom('payments')
      .select([
        'id',
        'number',
        'notes',
        sql<string>`to_char(payment_date, 'YYYY-MM-DD')`.as('date'),
      ])
      .where('company_id', '=', companyId)
      .where('direction', '=', 'in')
      .orderBy('payment_date')
      .orderBy('number')
      .execute();
    const goLive = (r: (typeof rows)[number]) => /converted at go-live/.test(r.notes ?? '');
    const fmt = (year: number, n: number) =>
      formatNumber(seq.prefix, n, seq.padding, year, seq.year_digits);
    const changes: { id: string; from: string; to: string }[] = [];
    const years = [...new Set(rows.map((r) => Number(r.date.slice(0, 4))))];
    for (const year of years) {
      const list = rows.filter((r) => Number(r.date.slice(0, 4)) === year);
      const converted = list.filter(goLive);
      if (!converted.length) continue;
      const head = fmt(year, 0).slice(0, -seq.padding);
      const others = list.filter((r) => !goLive(r));
      if (others.length) {
        // Receipts made in the ERP keep their numbers: only converted ones
        // carrying another year's number move, after the highest in use.
        let n = Math.max(
          0,
          ...list
            .filter((r) => r.number.startsWith(head))
            .map((r) => Number(/(\d+)$/.exec(r.number)?.[1] ?? 0)),
        );
        for (const r of converted)
          if (!r.number.startsWith(head))
            changes.push({ id: r.id, from: r.number, to: fmt(year, ++n) });
        continue;
      }
      // Only converted receipts in the year: numbered 1 upwards in date order.
      converted.forEach((r, i) => {
        const to = fmt(year, i + 1);
        if (to !== r.number) changes.push({ id: r.id, from: r.number, to });
      });
      if (year >= thisYear)
        await trx
          .updateTable('document_sequences')
          .set({ next_value: converted.length + 1, current_year: year, updated_at: new Date() })
          .where('company_id', '=', companyId)
          .where('document_type', '=', 'receipt_voucher')
          .execute();
    }
    await this.renumber(trx, 'payments', changes);
    return changes.map(({ from, to }) => ({ from, to }));
  }

  /**
   * A converted receipt with money left over pays the customer's open
   * invoice of exactly that amount, or all their open invoices when together
   * they come to exactly that amount. Anything else stays on account, listed.
   */
  private async applyReceipts(trx: Kysely<DB>, companyId: string) {
    const open = await trx
      .selectFrom('payments')
      .select(['id', 'number', 'party_id', 'amount', 'allocated'])
      .where('company_id', '=', companyId)
      .where('direction', '=', 'in')
      .where('status', '=', 'posted')
      .where('party_type', '=', 'customer')
      .where('notes', 'like', GO_LIVE_RECEIPT)
      .where(sql<boolean>`amount - allocated > 0`)
      .orderBy('payment_date')
      .execute();
    const done: { receipt: string; invoice: string; amount: string }[] = [];
    for (const p of open) {
      const left = new Decimal(p.amount).minus(p.allocated);
      const openInvoices = await trx
        .selectFrom('customer_invoices')
        .select(['id', 'number', sql<string>`total - amount_paid`.as('open')])
        .where('company_id', '=', companyId)
        .where('customer_id', '=', p.party_id)
        .where('status', 'in', ['posted', 'partially_paid'])
        .orderBy('invoice_date')
        .execute();
      // The one invoice open for exactly that amount; else all of them, when together they are.
      const exact = openInvoices.filter((i) => new Decimal(i.open).eq(left));
      const all = openInvoices.reduce((t, i) => t.plus(i.open), new Decimal(0));
      const pays =
        exact.length === 1 ? exact : all.eq(left) && openInvoices.length ? openInvoices : [];
      if (!pays.length) continue;
      for (const inv of pays) {
        await trx
          .insertInto('payment_allocations')
          .values({
            company_id: companyId,
            payment_id: p.id,
            invoice_id: inv.id,
            amount: new Decimal(inv.open).toFixed(2),
            applied: true,
          })
          .execute();
        await settleInvoice(trx, inv.id, new Decimal(inv.open));
      }
      await trx
        .updateTable('payments')
        .set({ allocated: new Decimal(p.allocated).plus(left).toFixed(2), updated_at: new Date() })
        .where('id', '=', p.id)
        .execute();
      done.push({
        receipt: p.number,
        invoice: pays.map((i) => i.number ?? '').join(', '),
        amount: left.toFixed(2),
      });
    }
    return done;
  }

  private async demo(trx: Kysely<DB>, ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const journals = await trx
      .selectFrom('journals as j')
      .select(['j.id', 'j.number'])
      .where('j.company_id', '=', companyId)
      .where('j.description', 'ilike', 'Demo%')
      .where('j.status', '=', 'posted')
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(selectFrom('journals as r').select('r.id').whereRef('r.reversal_of', '=', 'j.id')),
        ),
      )
      .execute();
    for (const j of journals)
      await this.posting.reverse(trx, ctx, j.id, {
        reason: 'Demo data removed before the real books start',
      });
    const customers = await trx
      .updateTable('customers')
      .set({ status: 'inactive', updated_at: new Date() })
      .where('company_id', '=', companyId)
      .where('status', '!=', 'inactive')
      // By code only: a real customer can carry DEMO in its name (DEMO 3.9, a KSA prospect).
      .where('code', 'ilike', 'DEMO%')
      .returning(['code', 'name'])
      .execute();
    const projects = await trx
      .updateTable('projects')
      .set({ status: 'cancelled', updated_at: new Date() })
      .where('company_id', '=', companyId)
      .where('code', 'ilike', 'PRJ-DEMO%')
      .where('status', '!=', 'cancelled')
      .returning(['code', 'name'])
      .execute();
    // A demo bank holds nothing once its journal is reversed: it leaves the lists.
    const banks = await trx
      .updateTable('bank_accounts')
      .set({ is_active: false })
      .where('company_id', '=', companyId)
      .where('is_active', '=', true)
      .where('name', 'ilike', 'Demo%')
      .where(
        sql<boolean>`(SELECT coalesce(sum(e.debit - e.credit), 0) FROM gl_entries e
                       WHERE e.account_id = bank_accounts.account_id) = 0`,
      )
      .returning(['code', 'name'])
      .execute();
    return { journals: journals.map((j) => j.number), customers, projects, banks };
  }

  /**
   * Converted invoices get what the printed invoice had or what the ERP would
   * have set: a due date on the company's customer terms (as posting an
   * invoice does), and the customer's TRN as printed on the archived copy.
   */
  private async dueDates(trx: Kysely<DB>, companyId: string) {
    const terms = await trx
      .selectFrom('finance_settings')
      .select('customer_terms_days')
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    const days = terms?.customer_terms_days ?? 30;
    const dated = await trx
      .updateTable('customer_invoices')
      .set({ due_date: sql`invoice_date + ${days}::int` })
      .where('company_id', '=', companyId)
      .where('due_date', 'is', null)
      .where('notes', 'like', '%Converted at go-live%')
      .returning(['number', sql<string>`to_char(due_date, 'YYYY-MM-DD')`.as('due')])
      .execute();
    const trn = await sql<{ number: string; trn: string }>`
      UPDATE customer_invoices i
         SET customer_trn = l.data->>'customer_trn'
        FROM legacy_documents l
       WHERE i.company_id = ${companyId}
         AND (i.customer_trn IS NULL OR i.customer_trn = '')
         AND l.company_id = i.company_id
         AND l.document_type = 'customer_invoice'
         AND l.number = i.number
         AND COALESCE(l.data->>'customer_trn', '') <> ''
         AND NOT EXISTS (SELECT 1 FROM legacy_documents n
                          WHERE n.company_id = l.company_id AND n.document_type = l.document_type
                            AND n.number = l.number AND n.revision > l.revision)
      RETURNING i.number, i.customer_trn AS trn`.execute(trx);
    const done = { days, dated: dated.length, trn: trn.rows.length, examples: dated.slice(0, 5) };
    return done;
  }
}
