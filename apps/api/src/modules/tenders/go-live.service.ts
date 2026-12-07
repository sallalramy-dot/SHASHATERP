import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, MigrationPromotionsTable } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { addDays } from '../finance/invoices.service';
import { PostingService } from '../finance/posting.service';
import { invoiceKey, orderToCash, type O2c } from './order-to-cash';
import { DEAL_REF } from './deal-activity';

/**
 * Go-live of the pre-ERP records (Rami, 2026-12-02): every inquiry of the
 * chosen years becomes a live chain in the ERP — opportunity and quotation
 * for each integrator quoted, and for a won job its sales order (the
 * customer POs), project, customer invoices and the receipts on them.
 *
 * "Open balances only": the converted invoices and receipts carry no
 * journal (their VAT was filed outside the ERP). What is still owed at the
 * cut-over date enters the ledger as one opening journal, receivable per
 * customer against opening balance equity, so the ledger agrees with the
 * receivables ledger from day one.
 *
 * The archive is untouched. Every converted record is listed in
 * migration_promotions, so a second run only converts inquiries that are
 * new since, and the archive rows of converted documents drop out of the
 * live lists. A dry run does all of it in a transaction that is rolled back
 * and returns the same report.
 */

export interface GoLiveOptions {
  /** Inquiries quoted, ordered, invoiced or paid on or after this date. */
  from: string;
  /** Opening-balance date; today when omitted. */
  cutover?: string | null;
  dryRun: boolean;
  /**
   * History run (Rami, 2026-12-04: every carried-over deal runs live): the
   * deals left out of the go-live window become live records too, closed as
   * won or lost. They were settled outside the ERP, so nothing reaches the
   * ledger: invoices still open in the archive are marked settled before the
   * ERP (and listed), receipts count only what they paid, no opening journal.
   */
  history?: boolean;
}

type Outcome = 'won' | 'lost' | 'open';

export interface GoLiveRow {
  tender: string;
  ref: string | null;
  title: string;
  customer: string | null;
  outcome: Outcome;
  stage: O2c['stage'];
  project: string | null;
  project_status: string | null;
  sales_order: string | null;
  quotations: string[];
  ordered: number;
  invoiced: number;
  received: number;
  open_receivable: number;
  unapplied: number;
  to_invoice: number;
  invoices: number;
  receipts: number;
  issues: string[];
}

class DryRun extends Error {
  constructor(readonly report: unknown) {
    super('dry run');
  }
}

const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
const m2 = (v: Decimal.Value) => D(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const QT = /SHA-QT-(\d\d)-\d{3,4}/i;
const qtOf = (n: string | null | undefined) => {
  const x = n ? QT.exec(n) : null;
  return x ? x[0].toUpperCase() : null;
};
const daysBetween = (a: string, b: string) =>
  (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;

interface Bid {
  id: string;
  tender_id: string;
  customer_id: string | null;
  integrator_name: string;
  quote_number: string | null;
  legacy_quote_number: string | null;
  opportunity_id: string | null;
  value: string | null;
  currency: string;
  bid_date: string | null;
  option_label: string | null;
  kind: 'bid' | 'budgetary';
  is_likely: boolean;
  outcome: string;
}

@Injectable()
export class GoLiveService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly posting: PostingService,
  ) {}

  async run(ctx: RequestContext, opts: GoLiveOptions) {
    if (!ctx.permissions?.has('migration.load'))
      throw new ForbiddenException('You may not load migrated data');
    try {
      return await this.db.transaction().execute(async (trx) => {
        const report = await this.convert(trx, ctx, opts);
        if (opts.dryRun) throw new DryRun(report);
        await this.audit.record(trx, ctx, {
          action: 'migration.go_live',
          entityType: 'company',
          entityId: ctx.companyId!,
          after: { ...opts, totals: report.totals },
        });
        return report;
      });
    } catch (e) {
      if (e instanceof DryRun) return e.report as Awaited<ReturnType<GoLiveService['convert']>>;
      throw e;
    }
  }

  async convert(trx: Kysely<DB>, ctx: RequestContext, opts: GoLiveOptions) {
    const companyId = ctx.companyId!;
    const userId = ctx.user?.id ?? null;
    const cutover = opts.cutover ?? (await this.posting.today(trx, companyId));
    const fromYear = Number(opts.from.slice(2, 4));
    // Serialise go-live runs per company.
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`go-live:${companyId}`}))`.execute(trx);
    await this.posting.ensureSetup(trx, companyId);
    await this.ensureSequences(trx, companyId);

    const promoted = await trx
      .selectFrom('migration_promotions')
      .select(['source_type', 'source_id', 'target_type', 'target_id'])
      .where('company_id', '=', companyId)
      .execute();
    const done = (type: string, id: string) =>
      promoted.some((p) => p.source_type === type && p.source_id === id);
    const promote = async (
      source_type: MigrationPromotionsTable['source_type'],
      source_id: string,
      target_type: MigrationPromotionsTable['target_type'],
      target_id: string,
    ) => {
      await trx
        .insertInto('migration_promotions')
        .values({
          company_id: companyId,
          source_type,
          source_id,
          target_type,
          target_id,
          created_by: userId,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
      promoted.push({ source_type, source_id, target_type, target_id });
    };

    const tenders = await trx
      .selectFrom('tenders as t')
      .select([
        'id',
        'number',
        'deal_no',
        DEAL_REF.as('deal_ref'),
        sql<boolean>`EXISTS (SELECT 1 FROM quotations q WHERE q.tender_id = t.id)`.as('has_quote'),
        'title',
        'end_client',
        'project_ref',
        'status',
        'winner_bid_id',
        'close_reason',
        'probability',
        sql<string>`to_char(created_at, 'YYYY-MM-DD')`.as('created_on'),
      ])
      .where('company_id', '=', companyId)
      .orderBy('number')
      .execute();
    const bids: Bid[] = tenders.length
      ? await trx
          .selectFrom('tender_bids')
          .select([
            'id',
            'tender_id',
            'customer_id',
            'integrator_name',
            'quote_number',
            'legacy_quote_number',
            'opportunity_id',
            'value',
            'currency',
            sql<string | null>`to_char(bid_date, 'YYYY-MM-DD')`.as('bid_date'),
            'option_label',
            'kind',
            'is_likely',
            'outcome',
          ])
          .where('company_id', '=', companyId)
          .orderBy('integrator_name')
          .orderBy('option_label', (ob) => ob.asc().nullsFirst())
          .execute()
      : [];
    const o2c = await orderToCash(
      trx,
      companyId,
      tenders.map((t) => ({
        id: t.id,
        numbers: [
          t.project_ref,
          ...bids
            .filter((b) => b.tender_id === t.id)
            .flatMap((b) => [b.quote_number, b.legacy_quote_number]),
        ].filter((n): n is string => !!n),
      })),
      { orders: true, invoices: true },
    );

    // Customers of the archived documents and quotes.
    const docIds = [...o2c.values()].flatMap((c) => [...c.orders, ...c.invoices].map((d) => d.id));
    const docCustomer = new Map(
      (docIds.length
        ? await trx
            .selectFrom('legacy_documents')
            .select(['id', 'customer_id'])
            .where('id', 'in', docIds)
            .execute()
        : []
      ).map((d) => [d.id, d.customer_id]),
    );
    const quoteNumbers = [
      ...new Set(bids.map((b) => qtOf(b.legacy_quote_number ?? b.quote_number)).filter(Boolean)),
    ] as string[];
    const legacyQuotes = quoteNumbers.length
      ? await trx
          .selectFrom('legacy_documents as l')
          .select([
            'l.id',
            'l.number',
            'l.customer_id',
            sql<string | null>`to_char(l.document_date, 'YYYY-MM-DD')`.as('date'),
            sql<string | null>`COALESCE(NULLIF(l.data->>'net', ''), l.net_amount::text)`.as('net'),
          ])
          .where('l.company_id', '=', companyId)
          .where('l.document_type', '=', 'quotation')
          .where('l.number', 'in', quoteNumbers)
          .orderBy('l.revision', 'desc')
          .execute()
      : [];
    const legacyQuote = (n: string) => legacyQuotes.find((q) => q.number === n);
    const customers = new Map(
      (
        await trx
          .selectFrom('customers')
          .select(['id', 'name'])
          .where('company_id', '=', companyId)
          .execute()
      ).map((c) => [c.id, c.name]),
    );

    const revenue = await this.posting.mapping(trx, companyId, 'revenue');
    const sr = await this.posting.taxCode(trx, companyId, 'SR');
    const zr = await this.posting.taxCode(trx, companyId, 'ZR').catch(() => sr);
    let bankId: string | null = null;

    const rows: GoLiveRow[] = [];
    const skipped: { tender: string; title: string; reason: string }[] = [];
    // Open balances created this run, per customer.
    const createdInvoices: { id: string; customer: string; total: Decimal; paid: Decimal }[] = [];
    const createdPayments: { customer: string; amount: Decimal; allocated: Decimal }[] = [];
    const invoiceNumbers: string[] = [];

    /**
     * A deal converted by an earlier run: invoices and receipts filed in the
     * archive since then (weekly OneDrive delta) join its live sales order and
     * project, and what they leave open joins the opening balances.
     */
    const catchUp = async (t: (typeof tenders)[number]) => {
      const target = (type: string) =>
        promoted.find(
          (p) => p.source_type === 'tender' && p.source_id === t.id && p.target_type === type,
        )?.target_id;
      const soId = target('sales_order');
      const projectId = target('project');
      if (!soId || !projectId) return null;
      const so = await trx
        .selectFrom('sales_orders')
        .select(['customer_id', sql<string>`to_char(order_date, 'YYYY-MM-DD')`.as('order_date')])
        .where('id', '=', soId)
        .executeTakeFirst();
      if (!so) return null;
      const c = o2c.get(t.id)!;
      // Archived only: the live ones are what earlier runs made.
      // Only the go-live window: older ones were settled outside the ERP (history).
      const fresh = c.invoices.filter(
        (d) =>
          !d.live &&
          !d.cancelled &&
          !done('legacy_document', d.id) &&
          !!d.date &&
          d.date >= opts.from,
      );
      const liveReceipt = (r: { id: string }) => r.id.includes(':');
      const freshReceipts = c.receipts.filter(
        (r) =>
          !liveReceipt(r) &&
          !done('legacy_receipt', r.id) &&
          r.amount > 0 &&
          (r.received_on ?? r.as_of ?? '') >= opts.from,
      );
      if (!fresh.length && !freshReceipts.length) return null;
      const issues: string[] = [];
      const row: GoLiveRow = {
        tender: t.number,
        ref: t.project_ref,
        title: t.title,
        customer: customers.get(so.customer_id) ?? null,
        outcome: 'won',
        stage: c.stage,
        project: null,
        project_status: null,
        sales_order: null,
        quotations: [],
        ordered: 0,
        invoiced: 0,
        received: 0,
        open_receivable: 0,
        unapplied: 0,
        to_invoice: c.to_invoice,
        invoices: 0,
        receipts: 0,
        issues,
      };
      const project = await trx
        .selectFrom('projects')
        .select(['code', 'status'])
        .where('id', '=', projectId)
        .executeTakeFirstOrThrow();
      row.project = project.code;
      row.project_status = project.status;
      const terms = await trx
        .selectFrom('finance_settings')
        .select('customer_terms_days')
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      // The project's open invoices, old and new, for the receipts to pay.
      const open = (
        await trx
          .selectFrom('customer_invoices')
          .select([
            'id',
            'number',
            'customer_id',
            'total',
            'amount_paid',
            sql<string>`to_char(invoice_date, 'YYYY-MM-DD')`.as('date'),
          ])
          .where('project_id', '=', projectId)
          .where('status', 'in', ['posted', 'partially_paid'])
          .execute()
      ).map((x) => ({
        id: x.id,
        number: x.number ?? '',
        customer: x.customer_id,
        date: x.date,
        total: D(x.total),
        paid: D(x.amount_paid),
        rec: null as (typeof createdInvoices)[number] | null,
      }));
      for (const d of fresh) {
        if (d.amount_unread || (d.total ?? d.net) === null) {
          issues.push(`${d.number}: amount not readable on the scan, not converted`);
          continue;
        }
        const clash = await trx
          .selectFrom('customer_invoices')
          .select('id')
          .where('company_id', '=', companyId)
          .where('number', '=', d.number)
          .executeTakeFirst();
        if (clash) {
          issues.push(`${d.number} is already an ERP invoice; kept as it is`);
          continue;
        }
        const customer = docCustomer.get(d.id) ?? so.customer_id;
        const total = m2(d.total ?? D(d.net!).times(1.05));
        const sub = m2(d.net ?? total.div(1.05));
        // VAT as printed when it is 5% within a dirham; above that, the rest is a non-VAT line.
        const vatAmt = total.minus(sub).minus(sub.times(0.05)).abs().lte(1)
          ? total.minus(sub)
          : m2(sub.times(0.05));
        const other = total.minus(sub).minus(vatAmt);
        const date = d.date ?? so.order_date;
        const printed = await trx
          .selectFrom('legacy_documents')
          .select(sql<string | null>`NULLIF(data->>'customer_trn', '')`.as('trn'))
          .where('id', '=', d.id)
          .executeTakeFirst();
        const inv = await trx
          .insertInto('customer_invoices')
          .values({
            company_id: companyId,
            number: d.number,
            status: 'posted',
            customer_id: customer,
            sales_order_id: soId,
            project_id: projectId,
            invoice_date: date,
            due_date: addDays(date, terms?.customer_terms_days ?? 30),
            customer_trn: printed?.trn ?? null,
            currency: d.currency,
            customer_reference: d.po_reference,
            subtotal: sub.plus(other).toFixed(2),
            vat_amount: vatAmt.toFixed(2),
            total: total.toFixed(2),
            total_base: total.toFixed(2),
            notes:
              'Issued outside the ERP around go-live and filed in OneDrive; converted from the archive.',
            posted_at: new Date(`${date}T00:00:00Z`),
            posted_by: userId,
            created_by: userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const lines = [
          {
            description: `${t.title}${d.po_reference ? ` (PO ${d.po_reference})` : ''}`,
            net: sub,
            vat: vatAmt,
            tax: vatAmt.isZero() ? zr.id : sr.id,
          },
          ...(other.abs().gt(0.009)
            ? [
                {
                  description: 'Adjustment, not subject to VAT (as printed)',
                  net: other,
                  vat: D(0),
                  tax: zr.id,
                },
              ]
            : []),
        ];
        for (const [i, l] of lines.entries())
          await trx
            .insertInto('customer_invoice_lines')
            .values({
              invoice_id: inv.id,
              line_no: i + 1,
              description: l.description,
              quantity: '1',
              unit_price: l.net.toFixed(2),
              line_total: l.net.toFixed(2),
              tax_code_id: l.tax,
              vat_amount: l.vat.toFixed(2),
              account_id: revenue,
              project_id: projectId,
            })
            .execute();
        await promote('legacy_document', d.id, 'customer_invoice', inv.id);
        invoiceNumbers.push(d.number);
        const rec = { id: inv.id, customer, total, paid: D(0) };
        createdInvoices.push(rec);
        open.push({ id: inv.id, number: d.number, customer, date, total, paid: D(0), rec });
        row.invoices++;
        row.invoiced = m2(D(row.invoiced).plus(total)).toNumber();
      }
      for (const r of [...freshReceipts].sort((a, b) =>
        (a.received_on ?? a.as_of ?? '').localeCompare(b.received_on ?? b.as_of ?? ''),
      )) {
        if (r.currency !== 'AED') {
          issues.push(`Payment of ${r.currency} ${r.amount} not converted (not AED)`);
          continue;
        }
        bankId ??= await this.bankAccount(trx, ctx);
        const keys = new Set(r.invoice_numbers.map(invoiceKey));
        const named = open.filter((x) => keys.has(invoiceKey(x.number)));
        const customer = named[0]?.customer ?? so.customer_id;
        const order = [
          ...named.filter((x) => x.customer === customer),
          ...open
            .filter((x) => x.customer === customer && !named.includes(x))
            .sort((a, b) => a.date.localeCompare(b.date)),
        ];
        let left = m2(r.amount);
        const allocations: { id: string; amount: Decimal }[] = [];
        for (const x of order) {
          if (left.lte(0)) break;
          const due = x.total.minus(x.paid);
          if (due.lte(0)) continue;
          const a = Decimal.min(due, left);
          allocations.push({ id: x.id, amount: a });
          x.paid = x.paid.plus(a);
          if (x.rec) x.rec.paid = x.paid;
          left = left.minus(a);
        }
        const date = r.received_on ?? r.as_of ?? cutover;
        const amount = m2(r.amount);
        const allocated = amount.minus(left);
        // Paying an invoice converted earlier moves money already in the ledger's opening receivable.
        const toOld = allocations
          .filter((a) => !createdInvoices.some((i) => i.id === a.id))
          .reduce((s, a) => s.plus(a.amount), D(0));
        const pay = await trx
          .insertInto('payments')
          .values({
            company_id: companyId,
            number: await this.sequences.issuedOn(trx, companyId, 'receipt_voucher', date),
            direction: 'in',
            status: 'posted',
            party_type: 'customer',
            party_id: customer,
            bank_account_id: bankId,
            payment_date: date,
            currency: 'AED',
            amount: amount.toFixed(2),
            amount_base: amount.toFixed(2),
            allocated: allocated.toFixed(2),
            method: /cheque|chq/i.test(r.note ?? '') ? 'cheque' : 'bank_transfer',
            reference:
              [r.invoice_numbers.join(', '), r.po_number]
                .filter(Boolean)
                .join(' · ')
                .slice(0, 200) || null,
            notes: [r.note, 'Received outside the ERP; converted from the archive.']
              .filter(Boolean)
              .join(' — '),
            posted_at: new Date(`${date}T00:00:00Z`),
            posted_by: userId,
            created_by: userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        for (const a of allocations)
          await trx
            .insertInto('payment_allocations')
            .values({
              company_id: companyId,
              payment_id: pay.id,
              invoice_id: a.id,
              amount: a.amount.toFixed(2),
              applied: true,
            })
            .execute();
        await promote('legacy_receipt', r.id, 'payment', pay.id);
        // Only what this run adds to the receivable counts in the journal.
        createdPayments.push({ customer, amount, allocated: allocated.minus(toOld) });
        row.receipts++;
        row.received = m2(D(row.received).plus(amount)).toNumber();
        if (left.gt(0)) {
          row.unapplied = m2(D(row.unapplied).plus(left)).toNumber();
          issues.push(`AED ${left.toFixed(2)} received with no open invoice to apply it to`);
        }
      }
      for (const x of open) {
        await trx
          .updateTable('customer_invoices')
          .set({
            amount_paid: x.paid.toFixed(2),
            status: x.paid.gte(x.total) ? 'paid' : x.paid.gt(0) ? 'partially_paid' : 'posted',
          })
          .where('id', '=', x.id)
          .execute();
        row.open_receivable = m2(D(row.open_receivable).plus(x.total.minus(x.paid))).toNumber();
      }
      return row;
    };

    for (const t of tenders) {
      if (done('tender', t.id)) {
        if (!opts.history) {
          const added = await catchUp(t);
          if (added) rows.push(added);
        }
        continue;
      }
      // A history run leaves deals that already have a quote in the ERP to the ERP.
      if (opts.history && t.has_quote) continue;
      const c = o2c.get(t.id)!;
      const mine = bids.filter((b) => b.tender_id === t.id);
      const years = [t.project_ref, ...mine.flatMap((b) => [b.quote_number, b.legacy_quote_number])]
        .map((n) => (n ? QT.exec(n) : null))
        .filter((x): x is RegExpExecArray => !!x)
        .map((x) => Number(x[1]));
      const dates = [
        ...mine.map((b) => b.bid_date),
        ...c.orders.map((d) => d.date),
        ...c.invoices.map((d) => d.date),
        ...c.receipts.map((r) => r.received_on ?? r.as_of),
      ].filter((d): d is string => !!d);
      if (!opts.history && !years.some((y) => y >= fromYear) && !dates.some((d) => d >= opts.from))
        continue;

      // Another deal for the same project is already live: its documents are counted there.
      if ([...c.orders, ...c.invoices].some((d) => d.live || done('legacy_document', d.id))) {
        skipped.push({
          tender: t.number,
          title: t.title,
          reason: 'its orders and invoices are already live under another deal (duplicate deal?)',
        });
        continue;
      }
      const issues: string[] = [];
      const liveOrders = c.orders.filter((d) => !d.cancelled);
      const liveInvoices = c.invoices.filter((d) => !d.cancelled);
      const won =
        t.status === 'won' ||
        liveOrders.length > 0 ||
        liveInvoices.length > 0 ||
        c.receipts.length > 0;

      // One quotation per quote number; several bids under one number are its options.
      const groups = new Map<string, Bid[]>();
      for (const b of mine) {
        const n =
          qtOf(b.legacy_quote_number ?? b.quote_number) ??
          (mine.length === 1 ? qtOf(t.project_ref) : null);
        if (!n) {
          issues.push(`${b.integrator_name}: no quote number, no quotation made`);
          continue;
        }
        groups.set(n, [...(groups.get(n) ?? []), b]);
      }
      if (!groups.size && qtOf(t.project_ref) && won) groups.set(qtOf(t.project_ref)!, []);
      const invoiceCustomer = liveInvoices.map((d) => docCustomer.get(d.id)).find(Boolean) ?? null;
      const orderCustomer = liveOrders.map((d) => docCustomer.get(d.id)).find(Boolean) ?? null;
      const groupCustomer = (n: string, g: Bid[]) =>
        g.find((b) => b.customer_id)?.customer_id ?? legacyQuote(n)?.customer_id ?? null;
      const winnerKey = won
        ? ([...groups.keys()].find((n) => groups.get(n)!.some((b) => b.id === t.winner_bid_id)) ??
          [...groups.keys()].find((n) => c.ordered_quotes.includes(n)) ??
          [...groups.keys()].find((n) => liveInvoices.some((d) => d.quote === n)) ??
          [...groups.keys()].find((n) => {
            const cu = groupCustomer(n, groups.get(n)!);
            return !!cu && (cu === invoiceCustomer || cu === orderCustomer);
          }) ??
          [...groups.keys()].find((n) => groups.get(n)!.some((b) => b.is_likely)) ??
          [...groups.keys()][0] ??
          null)
        : null;

      const row: GoLiveRow = {
        tender: t.number,
        ref: t.project_ref,
        title: t.title,
        customer: null,
        outcome: won ? 'won' : t.status === 'lost' || t.status === 'cancelled' ? 'lost' : 'open',
        stage: c.stage,
        project: null,
        project_status: null,
        sales_order: null,
        quotations: [],
        ordered: c.ordered,
        invoiced: c.invoiced,
        received: c.received,
        open_receivable: 0,
        unapplied: 0,
        to_invoice: c.to_invoice,
        invoices: 0,
        receipts: 0,
        issues,
      };
      const winnerCustomer = winnerKey
        ? (groupCustomer(winnerKey, groups.get(winnerKey)!) ?? invoiceCustomer ?? orderCustomer)
        : null;
      if (won && !winnerCustomer) {
        skipped.push({
          tender: t.number,
          title: t.title,
          reason: 'won, but no customer on the bid or its documents',
        });
        continue;
      }
      if (!groups.size) {
        skipped.push({ tender: t.number, title: t.title, reason: 'no quote number on file' });
        continue;
      }
      row.customer = winnerCustomer ? (customers.get(winnerCustomer) ?? null) : null;

      const outcomes: Outcome[] = [];
      let winQuote: {
        id: string;
        number: string;
        revision: number;
        option: string;
        opportunity: string;
        customer: string;
        net: Decimal;
      } | null = null;
      for (const [number, g] of groups) {
        const isWinner = number === winnerKey;
        const customer = isWinner ? winnerCustomer : groupCustomer(number, g);
        if (!customer) {
          issues.push(`${number}: no customer, no quotation made`);
          continue;
        }
        if (!row.customer) row.customer = customers.get(customer) ?? null;
        const lq = legacyQuote(number);
        const quoteDate =
          g
            .map((b) => b.bid_date)
            .filter((d): d is string => !!d)
            .sort()[0] ??
          lq?.date ??
          dates.sort()[0] ??
          t.created_on;
        const stale = !won && daysBetween(quoteDate, cutover) > 365;
        const outcome: Outcome = isWinner
          ? 'won'
          : won || t.status === 'lost' || t.status === 'cancelled' || stale
            ? 'lost'
            : 'open';
        const options = (g.length ? g : [null]).map((b, i) => {
          let v = D(b?.value ?? (g.length <= 1 ? lq?.net : null) ?? 0);
          if (isWinner && v.isZero()) v = D(Math.max(c.ordered, c.invoiced_net));
          return {
            bid: b,
            name:
              b?.option_label ??
              (g.length > 1 ? `Option ${String.fromCharCode(65 + i)}` : 'Base offer'),
            net: m2(v),
          };
        });
        const top = options.reduce((s, o) => Decimal.max(s, o.net), D(0));

        // Opportunity: the bid's own when it has one.
        let opportunityId = g.find((b) => b.opportunity_id)?.opportunity_id ?? null;
        if (!opportunityId) {
          const opp = await trx
            .insertInto('opportunities')
            .values({
              company_id: companyId,
              number: await this.sequences.next(trx, companyId, 'opportunity'),
              customer_id: customer,
              title: t.title,
              project_reference: number,
              stage: outcome === 'won' ? 'won' : outcome === 'lost' ? 'lost' : 'proposal',
              probability: outcome === 'won' ? 100 : outcome === 'lost' ? 0 : t.probability,
              estimated_value: top.toFixed(2),
              currency: g[0]?.currency ?? 'AED',
              source: 'Pre-ERP records',
              owner_id: userId,
              lost_reason:
                outcome !== 'lost'
                  ? null
                  : won
                    ? 'Another integrator won the project'
                    : (t.close_reason ?? (stale ? 'No PO within a year of the quote' : null)),
              notes: `Converted from inquiry ${t.number}${t.end_client ? ` (end client: ${t.end_client})` : ''}`,
              closed_at: outcome === 'open' ? null : new Date(`${quoteDate}T00:00:00Z`),
              created_by: userId,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          opportunityId = opp.id;
          for (const b of g) await promote('tender_bid', b.id, 'opportunity', opp.id);
          // One bid per opportunity (the options of a quote share it through the quotation).
          const lead =
            g.find((b) => b.id === t.winner_bid_id) ?? g.find((b) => b.is_likely) ?? g[0];
          if (lead)
            await trx
              .updateTable('tender_bids')
              .set({ opportunity_id: opp.id })
              .where('id', '=', lead.id)
              .execute();
        }

        // Quotation: the live one with that number, else made from the bid.
        const existing = await trx
          .selectFrom('quotations')
          .select(['id', 'revision', 'status', 'accepted_option_id', 'opportunity_id'])
          .where('company_id', '=', companyId)
          .where('number', '=', number)
          .where('status', 'not in', ['superseded', 'cancelled'])
          .executeTakeFirst();
        let quoteId: string;
        let revision: number;
        let winOption: string;
        if (existing) {
          quoteId = existing.id;
          revision = existing.revision;
          const opt = await trx
            .selectFrom('quotation_options')
            .select('id')
            .where('quotation_id', '=', existing.id)
            .orderBy('sort')
            .executeTakeFirstOrThrow();
          winOption = existing.accepted_option_id ?? opt.id;
          issues.push(`${number} was already in the ERP; kept as it is`);
        } else {
          const q = await trx
            .insertInto('quotations')
            .values({
              company_id: companyId,
              number,
              status: outcome === 'won' ? 'accepted' : outcome === 'lost' ? 'declined' : 'sent',
              customer_id: customer,
              opportunity_id: opportunityId,
              tender_id: t.id,
              project_name: t.title,
              project_reference: t.project_ref,
              quote_date: quoteDate,
              fx_rates: JSON.stringify({}) as never,
              vat_rate: '5.00',
              approval_amount: top.toFixed(2),
              sent_at: new Date(`${quoteDate}T00:00:00Z`),
              declined_reason:
                outcome !== 'lost'
                  ? null
                  : won
                    ? 'Another integrator won the project'
                    : (t.close_reason ?? 'No PO within a year of the quote'),
              internal_notes: `Converted from the pre-ERP records (inquiry ${t.number})`,
              salesperson_id: userId,
              created_by: userId,
            })
            .returning(['id', 'revision'])
            .executeTakeFirstOrThrow();
          quoteId = q.id;
          revision = q.revision;
          await this.sequences.advancePast(trx, companyId, 'quotation', number);
          winOption = '';
          for (const [i, o] of options.entries()) {
            const vat = m2(o.net.times(0.05));
            const opt = await trx
              .insertInto('quotation_options')
              .values({
                quotation_id: q.id,
                sort: i + 1,
                name: o.name,
                subtotal: o.net.toFixed(2),
                net_total: o.net.toFixed(2),
                price_ex_works: o.net.toFixed(2),
                vat_amount: vat.toFixed(2),
                grand_total: o.net.plus(vat).toFixed(2),
              })
              .returning('id')
              .executeTakeFirstOrThrow();
            const sec = await trx
              .insertInto('quotation_sections')
              .values({
                option_id: opt.id,
                sort: 1,
                title: 'Scope as quoted',
                price_display: 'lump_sum',
              })
              .returning('id')
              .executeTakeFirstOrThrow();
            await trx
              .insertInto('quotation_lines')
              .values({
                section_id: sec.id,
                sort: 1,
                description: t.title,
                stand_in: true,
                quantity: '1',
                unit_price_override: o.net.toFixed(2),
                unit_price: o.net.toFixed(2),
                line_total: o.net.toFixed(2),
              })
              .execute();
            if (!winOption || (o.bid && (o.bid.id === t.winner_bid_id || o.bid.is_likely)))
              winOption = opt.id;
          }
          if (outcome === 'won')
            await trx
              .updateTable('quotations')
              .set({ accepted_option_id: winOption })
              .where('id', '=', q.id)
              .execute();
          for (const b of g) await promote('tender_bid', b.id, 'quotation', q.id);
          if (lq) await promote('legacy_document', lq.id, 'quotation', q.id);
        }
        row.quotations.push(number);
        outcomes.push(outcome);
        if (isWinner)
          winQuote = {
            id: quoteId,
            number,
            revision,
            option: winOption,
            opportunity: opportunityId,
            customer,
            net: options.find((o) => o.bid?.id === t.winner_bid_id)?.net ?? top,
          };
      }

      // An inquiry nobody won is lost once each of its quotes is (no PO within a year).
      if (!won && outcomes.length && outcomes.every((o) => o === 'lost')) row.outcome = 'lost';

      if (won && winQuote) {
        const net = m2(
          Decimal.max(
            c.ordered,
            c.invoiced_net,
            liveOrders.length || liveInvoices.length ? 0 : winQuote.net,
          ),
        );
        const vat = m2(net.times(0.05));
        const orderDate =
          liveOrders
            .map((d) => d.date)
            .filter((d): d is string => !!d)
            .sort()[0] ??
          liveInvoices
            .map((d) => d.date)
            .filter((d): d is string => !!d)
            .sort()[0] ??
          cutover;
        const fullyInvoiced = liveInvoices.length > 0 && c.to_invoice <= 1;
        // History: what the archive still shows open was settled outside the ERP.
        const paid = fullyInvoiced && (opts.history || c.received >= c.invoiced - 1);
        const poNumbers = liveOrders.map((d) => d.number).join(', ');
        let soId: string;
        const liveSo = await trx
          .selectFrom('sales_orders')
          .select(['id', 'number'])
          .where('quotation_id', '=', winQuote.id)
          .where('status', '<>', 'cancelled')
          .executeTakeFirst();
        if (liveSo) {
          soId = liveSo.id;
          row.sales_order = liveSo.number;
          issues.push(`Sales order ${liveSo.number} was already in the ERP; kept as it is`);
        } else {
          const so = await trx
            .insertInto('sales_orders')
            .values({
              company_id: companyId,
              number: await this.sequences.issuedOn(
                trx,
                companyId,
                'sales_order',
                orderDate,
                t.deal_no,
              ),
              status: fullyInvoiced
                ? 'completed'
                : liveInvoices.length
                  ? 'in_progress'
                  : 'confirmed',
              customer_id: winQuote.customer,
              opportunity_id: winQuote.opportunity,
              quotation_id: winQuote.id,
              quotation_option_id: winQuote.option,
              quotation_number: winQuote.number,
              quotation_revision: winQuote.revision,
              project_name: t.title,
              project_reference: t.project_ref ?? winQuote.number,
              customer_po_number: poNumbers ? poNumbers.slice(0, 200) : null,
              customer_po_date:
                liveOrders
                  .map((d) => d.date)
                  .filter((d): d is string => !!d)
                  .sort()[0] ?? null,
              order_date: orderDate,
              vat_rate: '5.00',
              subtotal: net.toFixed(2),
              discount_amount: '0',
              net_total: net.toFixed(2),
              vat_amount: vat.toFixed(2),
              grand_total: net.plus(vat).toFixed(2),
              cost_total: '0',
              notes: `Converted from the pre-ERP records (inquiry ${t.number}). Cost not converted: see the costing sheet in the archive.`,
              created_by: userId,
            })
            .returning(['id', 'number'])
            .executeTakeFirstOrThrow();
          soId = so.id;
          row.sales_order = so.number;
          const lines: { description: string; net: Decimal }[] = liveOrders
            .filter((d) => (d.net ?? d.total) !== null)
            .map((d) => ({
              description: `Customer PO ${d.number}`,
              net: m2(d.net ?? D(d.total!).div(1.05)),
            }));
          const inLines = lines.reduce((s, l) => s.plus(l.net), D(0));
          if (net.minus(inLines).gt(1))
            lines.push({
              description: lines.length
                ? 'Invoiced beyond the POs on file'
                : 'As ordered and invoiced',
              net: m2(net.minus(inLines)),
            });
          for (const [i, l] of lines.entries())
            await trx
              .insertInto('sales_order_lines')
              .values({
                sales_order_id: so.id,
                line_no: i + 1,
                description: l.description,
                quantity: '1',
                uom: 'lot',
                unit_price: l.net.toFixed(2),
                line_total: l.net.toFixed(2),
                unit_cost: '0',
                line_cost: '0',
                delivered_qty: fullyInvoiced ? '1' : '0',
                invoiced_qty: fullyInvoiced ? '1' : '0',
              })
              .execute();
          await promote('tender', t.id, 'sales_order', so.id);
          for (const d of liveOrders) await promote('legacy_document', d.id, 'sales_order', so.id);
        }

        // Project.
        const code = opts.history ? t.deal_ref : winQuote.number.replace(/^SHA-QT-/, 'SHA-');
        const project =
          (await trx
            .selectFrom('projects')
            .select(['id', 'code', 'status', 'sales_order_id'])
            .where('company_id', '=', companyId)
            .where((eb) => eb.or([eb('sales_order_id', '=', soId), eb('code', '=', code)]))
            .executeTakeFirst()) ??
          (await trx
            .insertInto('projects')
            .values({
              company_id: companyId,
              code,
              name: t.title,
              status: opts.history
                ? paid
                  ? 'closed'
                  : 'completed'
                : paid
                  ? 'completed'
                  : 'active',
              tender_id: t.id,
              ...(opts.history ? { stage: paid ? 9 : 7, stage_changed_at: new Date() } : {}),
              customer_id: winQuote.customer,
              sales_order_id: soId,
              start_date: orderDate,
              end_date: paid
                ? (c.receipts
                    .map((r) => r.received_on ?? r.as_of)
                    .filter((d): d is string => !!d)
                    .sort()
                    .at(-1) ?? null)
                : null,
              contract_value: net.toFixed(2),
              description: `Converted from the pre-ERP records (inquiry ${t.number}${t.end_client ? `, end client ${t.end_client}` : ''}).`,
              created_by: userId,
            })
            .returning(['id', 'code', 'status', 'sales_order_id'])
            .executeTakeFirstOrThrow());
        if (!project.sales_order_id)
          await trx
            .updateTable('projects')
            .set({ sales_order_id: soId })
            .where('id', '=', project.id)
            .execute();
        row.project = project.code;
        row.project_status = project.status;
        await promote('tender', t.id, 'project', project.id);

        // Invoices, then the receipts on them.
        const inv = new Map<
          string,
          {
            id: string;
            number: string;
            customer: string;
            date: string;
            total: Decimal;
            paid: Decimal;
            rec: (typeof createdInvoices)[number];
          }
        >();
        for (const d of liveInvoices) {
          if (done('legacy_document', d.id)) continue;
          if (d.amount_unread || (d.total ?? d.net) === null) {
            issues.push(`${d.number}: amount not readable on the scan, not converted`);
            continue;
          }
          const clash = await trx
            .selectFrom('customer_invoices')
            .select('id')
            .where('company_id', '=', companyId)
            .where('number', '=', d.number)
            .executeTakeFirst();
          if (clash) {
            issues.push(`${d.number} is already an ERP invoice; kept as it is`);
            continue;
          }
          const customer = docCustomer.get(d.id) ?? winQuote.customer;
          const total = m2(d.total ?? D(d.net!).times(1.05));
          const sub = m2(d.net ?? total.div(1.05));
          const vatAmt = total.minus(sub);
          const date = d.date ?? orderDate;
          // As printed: the customer's TRN, and due on the company's customer terms.
          const printed = await trx
            .selectFrom('legacy_documents')
            .select(sql<string | null>`NULLIF(data->>'customer_trn', '')`.as('trn'))
            .where('id', '=', d.id)
            .executeTakeFirst();
          const terms = await trx
            .selectFrom('finance_settings')
            .select('customer_terms_days')
            .where('company_id', '=', companyId)
            .executeTakeFirst();
          const row2 = await trx
            .insertInto('customer_invoices')
            .values({
              company_id: companyId,
              number: d.number,
              status: 'posted',
              customer_id: customer,
              sales_order_id: soId,
              project_id: project.id,
              invoice_date: date,
              due_date: addDays(date, terms?.customer_terms_days ?? 30),
              customer_trn: printed?.trn ?? null,
              currency: d.currency,
              customer_reference: d.po_reference,
              subtotal: sub.toFixed(2),
              vat_amount: vatAmt.toFixed(2),
              total: total.toFixed(2),
              total_base: total.toFixed(2),
              notes: 'Issued before the ERP; VAT was filed outside the ERP. Converted at go-live.',
              posted_at: new Date(`${date}T00:00:00Z`),
              posted_by: userId,
              created_by: userId,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          await trx
            .insertInto('customer_invoice_lines')
            .values({
              invoice_id: row2.id,
              line_no: 1,
              description: `${t.title}${d.po_reference ? ` (PO ${d.po_reference})` : ''}`,
              quantity: '1',
              unit_price: sub.toFixed(2),
              line_total: sub.toFixed(2),
              tax_code_id: vatAmt.isZero() ? zr.id : sr.id,
              vat_amount: vatAmt.toFixed(2),
              account_id: revenue,
              project_id: project.id,
            })
            .execute();
          await promote('legacy_document', d.id, 'customer_invoice', row2.id);
          invoiceNumbers.push(d.number);
          const rec = { id: row2.id, customer, total, paid: D(0) };
          createdInvoices.push(rec);
          inv.set(invoiceKey(d.number), {
            id: row2.id,
            number: d.number,
            customer,
            date,
            total,
            paid: D(0),
            rec,
          });
          row.invoices++;
        }

        const receipts = [...c.receipts].sort((a, b) =>
          (a.received_on ?? a.as_of ?? '').localeCompare(b.received_on ?? b.as_of ?? ''),
        );
        for (const r of receipts) {
          if (done('legacy_receipt', r.id) || r.amount <= 0) continue;
          if (r.currency !== 'AED') {
            issues.push(`Payment of ${r.currency} ${r.amount} not converted (not AED)`);
            continue;
          }
          bankId ??= await this.bankAccount(trx, ctx);
          const named = r.invoice_numbers.map((n) => inv.get(invoiceKey(n))).filter((x) => !!x);
          // Paid by whoever the project's invoices are addressed to (the bid's
          // customer record can be a duplicate of the invoice's).
          const byDate = [...inv.values()].sort((a, b) => a.date.localeCompare(b.date));
          const customer =
            named[0]?.customer ??
            byDate.find((x) => x.total.gt(x.paid))?.customer ??
            byDate[0]?.customer ??
            winQuote.customer;
          const others = [...inv.values()]
            .filter((x) => x.customer === customer && !named.includes(x))
            .sort((a, b) => a.date.localeCompare(b.date));
          let left = m2(r.amount);
          const allocations: { id: string; amount: Decimal }[] = [];
          for (const x of [...named.filter((n) => n.customer === customer), ...others]) {
            if (left.lte(0)) break;
            const open = x.total.minus(x.paid);
            if (open.lte(0)) continue;
            const a = Decimal.min(open, left);
            allocations.push({ id: x.id, amount: a });
            x.paid = x.paid.plus(a);
            x.rec.paid = x.paid;
            left = left.minus(a);
          }
          const date = r.received_on ?? r.as_of ?? cutover;
          const allocated = m2(r.amount).minus(left);
          if (opts.history && left.gt(0)) {
            // Settled outside the ERP: only what pays the converted invoices comes in.
            issues.push(
              `AED ${left.toFixed(2)} of a receipt matched no converted invoice; left in the archive`,
            );
            left = D(0);
            if (allocated.lte(0)) continue;
          }
          const amount = opts.history ? allocated : m2(r.amount);
          const pay = await trx
            .insertInto('payments')
            .values({
              company_id: companyId,
              number: await this.sequences.issuedOn(trx, companyId, 'receipt_voucher', date),
              direction: 'in',
              status: 'posted',
              party_type: 'customer',
              party_id: customer,
              bank_account_id: bankId,
              payment_date: date,
              currency: 'AED',
              amount: amount.toFixed(2),
              amount_base: amount.toFixed(2),
              allocated: allocated.toFixed(2),
              method: /cheque|chq/i.test(r.note ?? '') ? 'cheque' : 'bank_transfer',
              reference:
                [r.invoice_numbers.join(', '), r.po_number]
                  .filter(Boolean)
                  .join(' · ')
                  .slice(0, 200) || null,
              notes: [r.note, 'Received before the ERP; converted at go-live.']
                .filter(Boolean)
                .join(' — '),
              posted_at: new Date(`${date}T00:00:00Z`),
              posted_by: userId,
              created_by: userId,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          for (const a of allocations)
            await trx
              .insertInto('payment_allocations')
              .values({
                company_id: companyId,
                payment_id: pay.id,
                invoice_id: a.id,
                amount: a.amount.toFixed(2),
                applied: true,
              })
              .execute();
          await promote('legacy_receipt', r.id, 'payment', pay.id);
          createdPayments.push({ customer, amount, allocated });
          row.receipts++;
          if (left.gt(0)) {
            row.unapplied = m2(D(row.unapplied).plus(left)).toNumber();
            issues.push(
              `AED ${left.toFixed(2)} received with no open invoice to apply it to (invoice missing from the archive?)`,
            );
          }
        }
        for (const x of inv.values()) {
          if (opts.history && x.paid.lt(x.total)) {
            issues.push(
              `${x.number}: AED ${x.total.minus(x.paid).toFixed(2)} open in the archive, marked settled before the ERP`,
            );
            await trx
              .updateTable('customer_invoices')
              .set({
                notes:
                  'Issued before the ERP and settled outside it (no payment on file). Converted as history.',
              })
              .where('id', '=', x.id)
              .execute();
            x.paid = x.total;
            x.rec.paid = x.total;
          }
          await trx
            .updateTable('customer_invoices')
            .set({
              amount_paid: x.paid.toFixed(2),
              status: x.paid.gte(x.total) ? 'paid' : x.paid.gt(0) ? 'partially_paid' : 'posted',
            })
            .where('id', '=', x.id)
            .execute();
          row.open_receivable = m2(D(row.open_receivable).plus(x.total.minus(x.paid))).toNumber();
        }
        for (const d of c.invoices.filter((x) => x.cancelled))
          issues.push(`${d.number} cancelled, not converted`);
      }
      // Converted: a later run leaves it alone (a won one is marked by its sales order).
      if (!done('tender', t.id) && row.quotations.length)
        await promote(
          'tender',
          t.id,
          'opportunity',
          await this.oppOf(trx, companyId, row.quotations[0]!),
        );
      rows.push(row);
    }

    // Opening balances: what is still owed at the cut-over, per customer.
    const byCustomer = new Map<string, Decimal>();
    for (const i of createdInvoices)
      byCustomer.set(i.customer, (byCustomer.get(i.customer) ?? D(0)).plus(i.total.minus(i.paid)));
    for (const p of createdPayments)
      byCustomer.set(
        p.customer,
        (byCustomer.get(p.customer) ?? D(0)).minus(p.amount.minus(p.allocated)),
      );
    const lines = [...byCustomer.entries()]
      .filter(([, v]) => !m2(v).isZero())
      .map(([customer, v]) => ({
        account: { key: 'receivable' as const },
        debit: m2(v).toFixed(2),
        partyType: 'customer' as const,
        partyId: customer,
        description: `Opening balance: ${customers.get(customer) ?? customer}`,
      }));
    const net = lines.reduce((s, l) => s.plus(l.debit), D(0));
    let journal: string | null = null;
    if (lines.length && !opts.history) {
      const runId = randomUUID();
      const j = await this.posting.post(trx, ctx, {
        date: cutover,
        sourceType: 'go_live',
        sourceId: runId,
        description: `Opening receivables at go-live (${cutover}): invoices issued before the ERP, less payments received`,
        kind: 'opening',
        lines: [
          ...lines,
          {
            account: { key: 'opening_equity' },
            credit: net.toFixed(2),
            description: 'Opening balance equity',
          },
        ],
      });
      if (j) {
        journal = j.number;
        await promote('cutover', runId, 'journal', j.id);
      }
    }

    // Numbering continues after the converted invoices of this year.
    if (!opts.history) await this.bumpInvoiceCounter(trx, companyId, invoiceNumbers, cutover);

    const sum = (k: keyof GoLiveRow) =>
      m2(rows.reduce((s, r) => s.plus(Number(r[k]) || 0), D(0))).toNumber();
    return {
      dry_run: opts.dryRun,
      from: opts.from,
      cutover,
      totals: {
        inquiries: rows.length,
        won: rows.filter((r) => r.outcome === 'won').length,
        lost: rows.filter((r) => r.outcome === 'lost').length,
        open: rows.filter((r) => r.outcome === 'open').length,
        projects_active: rows.filter((r) => r.project_status === 'active').length,
        projects_completed: rows.filter((r) => r.project_status === 'completed').length,
        quotations: rows.reduce((s, r) => s + r.quotations.length, 0),
        invoices: sum('invoices'),
        receipts: sum('receipts'),
        invoiced: sum('invoiced'),
        received: sum('received'),
        open_receivable: m2(
          createdInvoices.reduce((s, i) => s.plus(i.total.minus(i.paid)), D(0)),
        ).toNumber(),
        unapplied: m2(
          createdPayments.reduce((s, p) => s.plus(p.amount.minus(p.allocated)), D(0)),
        ).toNumber(),
        opening_journal: journal,
        opening_receivable: net.toNumber(),
      },
      skipped,
      rows,
    };
  }

  private async oppOf(trx: Kysely<DB>, companyId: string, number: string) {
    const q = await trx
      .selectFrom('quotations')
      .select(['id', 'opportunity_id'])
      .where('company_id', '=', companyId)
      .where('number', '=', number)
      .executeTakeFirstOrThrow();
    return q.opportunity_id ?? q.id;
  }

  /** Numbering the conversion uses, for a company set up before these existed. */
  private async ensureSequences(trx: Kysely<DB>, companyId: string) {
    for (const s of [
      { type: 'opportunity', prefix: 'OPP', padding: 4 },
      { type: 'sales_order', prefix: 'SO', padding: 6 },
    ])
      await trx
        .insertInto('document_sequences')
        .values({
          company_id: companyId,
          document_type: s.type,
          prefix: s.prefix,
          padding: s.padding,
          reset_yearly: true,
          show_year: true,
        })
        .onConflict((oc) => oc.columns(['company_id', 'document_type']).doNothing())
        .execute();
  }

  /** The bank the receipts went into: ADIB (the statements matched), made if missing. */
  private async bankAccount(trx: Kysely<DB>, ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const have = await trx
      .selectFrom('bank_accounts')
      .select(['id', 'code', 'bank_name'])
      .where('company_id', '=', companyId)
      .where('is_active', '=', true)
      .orderBy('created_at')
      .execute();
    const adib = have.find((b) => /adib|abu dhabi islamic/i.test(`${b.code} ${b.bank_name ?? ''}`));
    if (adib) return adib.id;
    const used = new Set(
      (
        await trx
          .selectFrom('bank_accounts')
          .select('account_id')
          .where('company_id', '=', companyId)
          .execute()
      ).map((b) => b.account_id),
    );
    const accounts = await trx
      .selectFrom('accounts')
      .select(['id', 'code', 'is_postable', 'parent_id'])
      .where('company_id', '=', companyId)
      .where('subtype', '=', 'bank')
      .execute();
    let accountId = accounts.find((a) => a.code === '1120' && !used.has(a.id))?.id;
    if (!accountId) {
      const parent = accounts.find((a) => a.code === '1100');
      const next =
        Math.max(1100, ...accounts.map((a) => Number(a.code)).filter((n) => n < 1200)) + 10;
      accountId = (
        await trx
          .insertInto('accounts')
          .values({
            company_id: companyId,
            code: String(next),
            name: 'Bank: ADIB current account',
            type: 'asset',
            subtype: 'bank',
            parent_id: parent?.id ?? null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    }
    const row = await trx
      .insertInto('bank_accounts')
      .values({
        company_id: companyId,
        code: 'ADIB',
        name: 'ADIB current account',
        bank_name: 'Abu Dhabi Islamic Bank',
        currency: 'AED',
        account_id: accountId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(trx, ctx, {
      action: 'bank_account.created',
      entityType: 'bank_account',
      entityId: row.id,
      after: { code: 'ADIB', reason: 'go-live of pre-ERP receipts' },
    });
    return row.id;
  }

  /** A yearly invoice counter continues after the highest converted number of the current year. */
  private async bumpInvoiceCounter(
    trx: Kysely<DB>,
    companyId: string,
    numbers: string[],
    today: string,
  ) {
    const year = Number(today.slice(0, 4));
    const yy = String(year % 100).padStart(2, '0');
    const used = numbers
      .map((n) => new RegExp(`^SHA-INV-${yy}-0*(\\d+)$`, 'i').exec(n))
      .filter((x): x is RegExpExecArray => !!x)
      .map((x) => Number(x[1]));
    const existing = await trx
      .selectFrom('customer_invoices')
      .select('number')
      .where('company_id', '=', companyId)
      .where('number', 'like', `SHA-INV-${yy}-%`)
      .execute();
    for (const e of existing) {
      const x = new RegExp(`^SHA-INV-${yy}-0*(\\d+)$`, 'i').exec(e.number ?? '');
      if (x) used.push(Number(x[1]));
    }
    if (!used.length) return;
    const max = Math.max(...used);
    await trx
      .updateTable('document_sequences')
      .set({
        next_value: sql`GREATEST(CASE WHEN reset_yearly AND current_year IS DISTINCT FROM ${year} THEN 1 ELSE next_value END, ${max + 1})`,
        current_year: year,
        updated_at: new Date(),
      })
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'customer_invoice')
      .execute();
  }
}
