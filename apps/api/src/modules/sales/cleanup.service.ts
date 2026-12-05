import { randomUUID } from 'node:crypto';
import {
  ForbiddenException,
  Inject,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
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

  /**
   * Line receivables up with the receivables sheet (Rami, 2026-12-04: the
   * sheet is what is still expected; anything else was cleared and received).
   *
   *  - settle: ERP invoices the sheet shows paid or does not list are marked
   *    settled before the ERP;
   *  - cleared: receipts that paid invoices issued before the ERP and never
   *    brought in are marked fully applied to them.
   *
   * The ledger follows in one opening journal against opening balance equity
   * (as the go-live opening did), so ledger receivables still equal the open
   * invoices less unapplied receipts. Each row keeps a note of why.
   */
  async align(
    ctx: RequestContext,
    input: {
      dryRun: boolean;
      asOf: string;
      settle: { invoice: string; reason: string }[];
      cleared: { receipt: string; reason: string }[];
      orders?: { order: string; customerCode?: string; dropLines?: string[] }[];
      moves?: { invoice: string; toOrder: string }[];
      reallocate?: { receipt: string; invoices: { invoice: string; amount: string }[] }[];
    },
  ) {
    if (!ctx.permissions?.has('migration.load'))
      throw new ForbiddenException('You may not load migrated data');
    const companyId = ctx.companyId!;
    try {
      return await this.db.transaction().execute(async (trx) => {
        const lines: {
          account: { key: 'receivable' | 'opening_equity' };
          debit?: string;
          credit?: string;
          partyType?: 'customer';
          partyId?: string;
          description: string;
        }[] = [];
        const settled: { invoice: string; customer: string; amount: string }[] = [];
        const cleared: { receipt: string; customer: string; amount: string }[] = [];
        const skipped: { ref: string; why: string }[] = [];
        const repaired: string[] = [];
        // Invoices filed under the wrong order of the same customer.
        for (const m of input.moves ?? []) {
          const to = await trx
            .selectFrom('sales_orders as so')
            .leftJoin('projects as p', 'p.sales_order_id', 'so.id')
            .select(['so.id', 'so.number', 'p.id as project_id'])
            .where('so.company_id', '=', companyId)
            .where('so.number', '=', m.toOrder)
            .executeTakeFirst();
          const moved = to
            ? await trx
                .updateTable('customer_invoices')
                .set({ sales_order_id: to.id, project_id: to.project_id, updated_at: new Date() })
                .where('company_id', '=', companyId)
                .where('number', '=', m.invoice)
                .returning('number')
                .executeTakeFirst()
            : undefined;
          if (!moved)
            skipped.push({
              ref: m.invoice,
              why: to ? 'invoice not found' : `order ${m.toOrder} not found`,
            });
          else repaired.push(`${m.invoice} → ${m.toOrder}`);
        }
        // Orders filed on the wrong customer, or carrying a line that is another order's.
        for (const o of input.orders ?? []) {
          const so = await trx
            .selectFrom('sales_orders')
            .select(['id', 'number', 'vat_rate'])
            .where('company_id', '=', companyId)
            .where('number', '=', o.order)
            .executeTakeFirst();
          if (!so) {
            skipped.push({ ref: o.order, why: 'order not found' });
            continue;
          }
          if (o.customerCode) {
            const c = await trx
              .selectFrom('customers')
              .select('id')
              .where('company_id', '=', companyId)
              .where('code', '=', o.customerCode)
              .executeTakeFirst();
            if (!c) {
              skipped.push({ ref: o.order, why: `customer ${o.customerCode} not found` });
              continue;
            }
            await trx
              .updateTable('sales_orders')
              .set({ customer_id: c.id })
              .where('id', '=', so.id)
              .execute();
            await trx
              .updateTable('projects')
              .set({ customer_id: c.id })
              .where('sales_order_id', '=', so.id)
              .execute();
            repaired.push(`${so.number}: customer ${o.customerCode}`);
          }
          if (o.dropLines?.length) {
            // A line goes only when what stays still covers what is invoiced on the order
            // (after the moves above), so an order is never left invoiced beyond its value.
            const keep = await trx
              .selectFrom('sales_order_lines')
              .select(sql<string>`COALESCE(sum(line_total), 0)`.as('net'))
              .where('sales_order_id', '=', so.id)
              .where('description', 'not in', o.dropLines)
              .executeTakeFirstOrThrow();
            const billed = await trx
              .selectFrom('customer_invoices')
              .select(
                sql<string>`COALESCE(sum(CASE WHEN kind = 'credit_note' THEN -1 ELSE 1 END * subtotal), 0)`.as(
                  'net',
                ),
              )
              .where('sales_order_id', '=', so.id)
              .where('status', 'in', ['posted', 'partially_paid', 'paid'])
              .executeTakeFirstOrThrow();
            if (new Decimal(billed.net).gt(new Decimal(keep.net).plus('0.01'))) {
              skipped.push({
                ref: o.order,
                why: `invoiced ${billed.net} is more than the ${keep.net} left without those lines`,
              });
              continue;
            }
            const gone = await trx
              .deleteFrom('sales_order_lines')
              .where('sales_order_id', '=', so.id)
              .where('description', 'in', o.dropLines)
              .returning('description')
              .execute();
            await trx
              .updateTable('sales_order_lines')
              .set({ invoiced_qty: sql`LEAST(invoiced_qty, quantity)` })
              .where('sales_order_id', '=', so.id)
              .execute();
            const sum = await trx
              .selectFrom('sales_order_lines')
              .select(sql<string>`COALESCE(sum(line_total), 0)`.as('net'))
              .where('sales_order_id', '=', so.id)
              .executeTakeFirstOrThrow();
            const net = new Decimal(sum.net);
            const vat = net.times(so.vat_rate).div(100).toDecimalPlaces(2);
            await trx
              .updateTable('sales_orders')
              .set({
                subtotal: net.toFixed(2),
                discount_amount: '0',
                net_total: net.toFixed(2),
                vat_amount: vat.toFixed(2),
                grand_total: net.plus(vat).toFixed(2),
                updated_at: new Date(),
              })
              .where('id', '=', so.id)
              .execute();
            repaired.push(
              `${so.number}: removed ${gone.map((g) => `"${g.description}"`).join(', ') || 'nothing'}; net ${net.toFixed(2)}`,
            );
          }
        }
        // Receipts applied to the wrong invoices: taken off, applied again as stated.
        for (const r of input.reallocate ?? []) {
          const p = await trx
            .selectFrom('payments')
            .select(['id', 'number', 'amount', 'party_id'])
            .where('company_id', '=', companyId)
            .where('number', '=', r.receipt)
            .where('direction', '=', 'in')
            .where('status', '=', 'posted')
            .forUpdate()
            .executeTakeFirst();
          if (!p) {
            skipped.push({ ref: r.receipt, why: 'receipt not found' });
            continue;
          }
          const total = r.invoices.reduce((t, x) => t.plus(x.amount), new Decimal(0));
          if (total.gt(p.amount)) {
            skipped.push({
              ref: r.receipt,
              why: `applies ${total.toFixed(2)}, more than its ${p.amount}`,
            });
            continue;
          }
          const old = await trx
            .deleteFrom('payment_allocations')
            .where('payment_id', '=', p.id)
            .returning(['invoice_id', 'amount'])
            .execute();
          for (const a of old)
            if (a.invoice_id) await settleInvoice(trx, a.invoice_id, new Decimal(a.amount).neg());
          for (const x of r.invoices) {
            const inv = await trx
              .selectFrom('customer_invoices')
              .select(['id', 'customer_id'])
              .where('company_id', '=', companyId)
              .where('number', '=', x.invoice)
              .executeTakeFirst();
            if (!inv || inv.customer_id !== p.party_id)
              throw new UnprocessableEntityException(
                `${r.receipt}: ${x.invoice} ${inv ? "is another customer's invoice" : 'not found'}`,
              );
            await trx
              .insertInto('payment_allocations')
              .values({
                company_id: companyId,
                payment_id: p.id,
                invoice_id: inv.id,
                amount: new Decimal(x.amount).toFixed(2),
                applied: true,
              })
              .execute();
            await settleInvoice(trx, inv.id, new Decimal(x.amount));
          }
          await trx
            .updateTable('payments')
            .set({ allocated: total.toFixed(2), updated_at: new Date() })
            .where('id', '=', p.id)
            .execute();
          repaired.push(`${r.receipt} applied to ${r.invoices.map((x) => x.invoice).join(', ')}`);
        }
        for (const s of input.settle) {
          const inv = await trx
            .selectFrom('customer_invoices as i')
            .innerJoin('customers as c', 'c.id', 'i.customer_id')
            .select([
              'i.id',
              'i.number',
              'i.total',
              'i.amount_paid',
              'i.status',
              'i.fx_rate',
              'i.customer_id',
              'c.name',
              'i.notes',
            ])
            .where('i.company_id', '=', companyId)
            .where('i.number', '=', s.invoice)
            .where('i.kind', '=', 'invoice')
            .forUpdate()
            .executeTakeFirst();
          if (!inv || !['posted', 'partially_paid'].includes(inv.status)) {
            skipped.push({ ref: s.invoice, why: inv ? `already ${inv.status}` : 'not found' });
            continue;
          }
          const open = new Decimal(inv.total).minus(inv.amount_paid);
          await trx
            .updateTable('customer_invoices')
            .set({
              amount_paid: inv.total,
              status: 'paid',
              notes: [
                inv.notes,
                `Settled before the ERP per the receivables sheet of ${input.asOf}: ${s.reason}`,
              ]
                .filter(Boolean)
                .join('\n'),
              updated_at: new Date(),
            })
            .where('id', '=', inv.id)
            .execute();
          const base = open.times(inv.fx_rate).toDecimalPlaces(2);
          lines.push({
            account: { key: 'receivable' },
            credit: base.toFixed(2),
            partyType: 'customer',
            partyId: inv.customer_id,
            description: `${inv.number} settled before the ERP`,
          });
          settled.push({ invoice: inv.number ?? '', customer: inv.name, amount: base.toFixed(2) });
        }
        for (const c of input.cleared) {
          const p = await trx
            .selectFrom('payments as p')
            .innerJoin('customers as c', 'c.id', 'p.party_id')
            .select([
              'p.id',
              'p.number',
              'p.amount',
              'p.allocated',
              'p.fx_rate',
              'p.party_id',
              'p.notes',
              'c.name',
            ])
            .where('p.company_id', '=', companyId)
            .where('p.number', '=', c.receipt)
            .where('p.direction', '=', 'in')
            .where('p.status', '=', 'posted')
            .forUpdate()
            .executeTakeFirst();
          const left = p ? new Decimal(p.amount).minus(p.allocated) : new Decimal(0);
          if (!p || left.lte(0)) {
            skipped.push({ ref: c.receipt, why: p ? 'nothing left to apply' : 'not found' });
            continue;
          }
          await trx
            .updateTable('payments')
            .set({
              allocated: p.amount,
              notes: [
                p.notes,
                `${left.toFixed(2)} applied to invoices issued before the ERP (receivables sheet of ${input.asOf}): ${c.reason}`,
              ]
                .filter(Boolean)
                .join(' — '),
              updated_at: new Date(),
            })
            .where('id', '=', p.id)
            .execute();
          const base = left.times(p.fx_rate).toDecimalPlaces(2);
          lines.push({
            account: { key: 'receivable' },
            debit: base.toFixed(2),
            partyType: 'customer',
            partyId: p.party_id,
            description: `${p.number} applied to invoices before the ERP`,
          });
          cleared.push({ receipt: p.number, customer: p.name, amount: base.toFixed(2) });
        }
        const net = lines.reduce(
          (t, l) => t.plus(l.debit ?? 0).minus(l.credit ?? 0),
          new Decimal(0),
        );
        let journal: string | null = null;
        if (lines.length) {
          if (!net.isZero())
            lines.push({
              account: { key: 'opening_equity' },
              ...(net.gt(0) ? { credit: net.toFixed(2) } : { debit: net.neg().toFixed(2) }),
              description: 'Opening balance equity',
            });
          const j = await this.posting.post(trx, ctx, {
            date: input.asOf,
            sourceType: 'go_live',
            sourceId: randomUUID(),
            description: `Receivables aligned with the receivables sheet of ${input.asOf}`,
            kind: 'opening',
            lines,
          });
          journal = j?.number ?? null;
        }
        const report = {
          dry_run: input.dryRun,
          totals: {
            invoices_settled: settled.length,
            invoices_settled_amount: settled
              .reduce((t, x) => t.plus(x.amount), new Decimal(0))
              .toFixed(2),
            receipts_cleared: cleared.length,
            receipts_cleared_amount: cleared
              .reduce((t, x) => t.plus(x.amount), new Decimal(0))
              .toFixed(2),
            repairs: repaired.length,
            skipped: skipped.length,
          },
          journal,
          repaired,
          settled,
          cleared,
          skipped,
        };
        if (input.dryRun) throw new DryRun(report);
        await this.audit.record(trx, ctx, {
          action: 'migration.receivables_aligned',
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
}
