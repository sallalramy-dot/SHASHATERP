import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { GoLiveService } from '../tenders/go-live.service';
import { ratesOn } from '../fx/fx.service';
import { QuotationsService } from './quotations.service';

/**
 * Live deals (Rami, 2026-12-04): every deal carried over from before the ERP
 * runs as a live ERP record, mapped across the modules.
 *
 *  1. History: deals outside the go-live window become live too (opportunity,
 *     quotes, and for a won one its sales order, project, invoices and
 *     receipts), closed as won or lost, with no ledger effect.
 *  2. Quotes: every quote that still has the one-line stand-in from go-live
 *     gets its real options and lines from its costing workbook, and is
 *     linked to the workbook (Open in Excel, two-way sync).
 *  3. Deals: status, winner and last activity follow their quotes and orders,
 *     so the pipeline and the one-year expiry see the real dates.
 *  4. Supplier POs: the archived ones become live purchase orders (closed,
 *     received, no stock or ledger effect), linked to their project or deal.
 *
 * It runs once and can run again: each step only takes what is not live yet.
 * A dry run does all of it in a transaction that is rolled back.
 */

class DryRun extends Error {
  constructor(readonly report: unknown) {
    super('dry run');
  }
}

const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);

export interface QuoteRow {
  number: string;
  revision: number;
  status: string;
  before: string;
  after: string | null;
  sheet: string | null;
  difference: string | null;
  /** The workbook does not match what was quoted: the quote keeps what it has, for review. */
  held?: boolean;
  notes: string[];
}

@Injectable()
export class LiveDealsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly goLive: GoLiveService,
    private readonly quotations: QuotationsService,
  ) {}

  async run(ctx: RequestContext, opts: { dryRun: boolean }) {
    if (!ctx.permissions?.has('migration.load'))
      throw new ForbiddenException('You may not load migrated data');
    try {
      return await this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtext(${`go-live:${ctx.companyId}`}))`.execute(
          trx,
        );
        const history = await this.goLive.convert(trx, ctx, {
          from: '2000-01-01',
          history: true,
          dryRun: opts.dryRun,
        });
        const quotes = await this.fillQuotes(trx, ctx.companyId!);
        const deals = await this.syncDeals(trx, ctx.companyId!);
        const purchaseOrders = await this.supplierPos(trx, ctx);
        const report = {
          dry_run: opts.dryRun,
          totals: {
            // Deals brought live by this run; ones with no customer are listed, not counted.
            history_deals: history.rows.filter((r) => r.quotations.length > 0).length,
            history_without_customer: history.rows.filter((r) => !r.quotations.length).length,
            history_won: history.totals.won,
            history_lost: history.totals.lost,
            history_quotations: history.totals.quotations,
            history_invoices: history.totals.invoices,
            history_receipts: history.totals.receipts,
            quotes_filled: quotes.filter((q) => q.after !== null).length,
            quotes_held_for_review: quotes.filter((q) => q.held).length,
            quotes_without_sheet: quotes.filter((q) => q.after === null && !q.held).length,
            quotes_price_changed: quotes.filter(
              (q) => q.difference !== null && D(q.difference).abs().gt(1),
            ).length,
            deals_won: deals.won,
            deals_lost: deals.lost,
            deals_close_dated: deals.closeDated,
            deals_dated: deals.dated,
            purchase_orders: purchaseOrders.made,
            purchase_orders_linked: purchaseOrders.linked,
          },
          history: { skipped: history.skipped, rows: history.rows },
          quotes,
          purchase_orders: purchaseOrders.rows,
        };
        if (opts.dryRun) throw new DryRun(report);
        await this.audit.record(trx, ctx, {
          action: 'migration.live_deals',
          entityType: 'company',
          entityId: ctx.companyId!,
          after: report.totals,
        });
        return report;
      });
    } catch (e) {
      if (e instanceof DryRun) return e.report as Record<string, unknown>;
      throw e;
    }
  }

  /** Quotes still on the go-live stand-in get the lines of their costing workbook. */
  private async fillQuotes(trx: Kysely<DB>, companyId: string): Promise<QuoteRow[]> {
    const quotes = await trx
      .selectFrom('quotations')
      .select(['id', 'number', 'revision', 'status'])
      .where('company_id', '=', companyId)
      .where('status', 'not in', ['superseded', 'cancelled'])
      .where('workbook_path', 'is', null)
      .orderBy('number')
      .execute();
    const rows: QuoteRow[] = [];
    for (const q of quotes) {
      if (!(await this.quotations.isPlaceholder(trx, q.id))) continue;
      const sheet = await trx
        .selectFrom('legacy_documents')
        .select(['id', 'data', 'source_path'])
        .where('company_id', '=', companyId)
        .where('document_type', '=', 'costing_sheet')
        .where('number', '=', q.number)
        .orderBy('revision', 'desc')
        .executeTakeFirst();
      const base = {
        number: q.number,
        revision: q.revision,
        status: q.status,
      };
      if (!sheet) {
        const net = await this.net(trx, q.id);
        rows.push({
          ...base,
          before: net,
          after: null,
          sheet: null,
          difference: null,
          notes: ['No costing workbook: the quote keeps its one line and total'],
        });
        continue;
      }
      await sql`SAVEPOINT live_quote`.execute(trx);
      let r = await this.quotations.applyCosting(trx, q.id, sheet);
      const before = r.before[0] ?? '0';
      if (r.applied) {
        // The quote must come out at what was quoted (to the dirham); if the
        // ERP's pricing of the lines doesn't, the quote is put back as it was.
        const off = r.after.map((a, i) =>
          D(a)
            .minus(r.before[i] ?? 0)
            .abs(),
        );
        if (off.some((x) => x.gt(1))) {
          await sql`ROLLBACK TO SAVEPOINT live_quote`.execute(trx);
          r = {
            applied: false as const,
            before: r.before,
            held: `The workbook lines price at ${r.after.join(', ')} in the ERP against ${r.before.join(', ')} quoted`,
          };
        }
      }
      await sql`RELEASE SAVEPOINT live_quote`.execute(trx);
      if (!r.applied) {
        rows.push({
          ...base,
          before,
          after: null,
          sheet: null,
          difference: null,
          held: true,
          notes: [r.held],
        });
        continue;
      }
      const after = r.after[0] ?? '0';
      rows.push({
        ...base,
        before,
        after,
        sheet: r.sheetNets[0] ?? null,
        difference: D(after).minus(before).toFixed(2),
        notes: r.notes,
      });
    }
    return rows;
  }

  private async net(trx: Kysely<DB>, id: string) {
    const o = await trx
      .selectFrom('quotation_options')
      .select('net_total')
      .where('quotation_id', '=', id)
      .orderBy('sort')
      .executeTakeFirst();
    return o?.net_total ?? '0';
  }

  /**
   * Deal status follows the live documents: won when a quote is accepted or
   * ordered, lost when every quote is declined. Last activity is the latest
   * real date on the deal (not the day it was imported).
   */
  private async syncDeals(trx: Kysely<DB>, companyId: string) {
    const won = await sql<{ id: string }>`
      UPDATE tenders t
         SET status = 'won',
             winner_bid_id = COALESCE(t.winner_bid_id, (
               SELECT b.id FROM tender_bids b
                 JOIN quotations q ON q.tender_id = t.id AND q.status = 'accepted'
                WHERE b.tender_id = t.id
                  AND (b.quote_number = q.number OR b.legacy_quote_number = q.number)
                ORDER BY b.is_likely DESC LIMIT 1)),
             -- Won on the day of its first order (else the accepted quote's date).
             closed_at = COALESCE(t.closed_at, (
               SELECT LEAST(
                 (SELECT min(so.order_date)::timestamptz FROM sales_orders so
                    JOIN quotations q2 ON q2.id = so.quotation_id WHERE q2.tender_id = t.id),
                 min(COALESCE(q.sent_at, q.quote_date::timestamptz)))
                 FROM quotations q WHERE q.tender_id = t.id AND q.status = 'accepted'), now()),
             lost_reason_code = NULL,
             updated_at = now()
       WHERE t.company_id = ${companyId}
         AND t.status = 'open'
         AND EXISTS (SELECT 1 FROM quotations q
                      WHERE q.tender_id = t.id AND q.status = 'accepted')
      RETURNING t.id`.execute(trx);
    const lost = await sql<{ id: string }>`
      UPDATE tenders t
         SET status = 'lost',
             lost_reason_code = CASE
               WHEN EXISTS (SELECT 1 FROM quotations q WHERE q.tender_id = t.id
                             AND q.declined_reason ILIKE 'Another integrator%') THEN 'integrator_lost'
               WHEN NOT EXISTS (SELECT 1 FROM quotations q WHERE q.tender_id = t.id
                                 AND q.declined_reason IS NOT NULL
                                 AND q.declined_reason NOT ILIKE 'No PO within%') THEN 'expired'
               ELSE 'other' END,
             close_reason = COALESCE(t.close_reason, (
               SELECT q.declined_reason FROM quotations q
                WHERE q.tender_id = t.id AND q.declined_reason IS NOT NULL
                ORDER BY q.quote_date DESC LIMIT 1)),
             -- Lost as of its last quote (the one-year rule counts from there).
             closed_at = COALESCE(t.closed_at, (
               SELECT max(COALESCE(q.sent_at, q.quote_date::timestamptz))
                 FROM quotations q WHERE q.tender_id = t.id
                  AND q.status NOT IN ('superseded', 'cancelled')), now()),
             updated_at = now()
       WHERE t.company_id = ${companyId}
         AND t.status = 'open'
         AND EXISTS (SELECT 1 FROM quotations q
                      WHERE q.tender_id = t.id AND q.status NOT IN ('superseded', 'cancelled'))
         AND NOT EXISTS (SELECT 1 FROM quotations q
                          WHERE q.tender_id = t.id
                            AND q.status NOT IN ('superseded', 'cancelled', 'declined'))
      RETURNING t.id`.execute(trx);
    // Deals imported already closed carry the import day as their close date:
    // a won deal closed on its first order (else its accepted quote), a lost
    // one on its last quote.
    const redated = await sql<{ id: string }>`
      WITH d AS (
        SELECT t.id, CASE WHEN t.status = 'won' THEN LEAST(
            (SELECT min(so.order_date)::timestamptz FROM sales_orders so
               JOIN quotations q ON q.id = so.quotation_id WHERE q.tender_id = t.id),
            (SELECT min(COALESCE(q.sent_at, q.quote_date::timestamptz)) FROM quotations q
              WHERE q.tender_id = t.id AND q.status = 'accepted'))
          ELSE (SELECT max(COALESCE(q.sent_at, q.quote_date::timestamptz)) FROM quotations q
                 WHERE q.tender_id = t.id AND q.status NOT IN ('superseded', 'cancelled'))
          END AS at
          FROM tenders t
         WHERE t.company_id = ${companyId}
           AND t.status IN ('won', 'lost')
           AND t.closed_at < t.created_at + interval '1 day')
      UPDATE tenders t SET closed_at = d.at
        FROM d WHERE d.id = t.id AND d.at < t.created_at - interval '1 day'
         AND d.at IS DISTINCT FROM t.closed_at
      RETURNING t.id`.execute(trx);
    // The latest real date on the deal: bids, quotes, orders, invoices, activities.
    const dated = await sql<{ id: string }>`
      WITH d AS (
        SELECT t.id, GREATEST(
          (SELECT max(b.bid_date)::timestamptz FROM tender_bids b WHERE b.tender_id = t.id),
          (SELECT max(GREATEST(q.quote_date::timestamptz, COALESCE(q.sent_at, q.quote_date::timestamptz)))
             FROM quotations q WHERE q.tender_id = t.id),
          (SELECT max(so.order_date)::timestamptz FROM sales_orders so
             JOIN quotations q ON q.id = so.quotation_id WHERE q.tender_id = t.id),
          (SELECT max(i.invoice_date)::timestamptz FROM customer_invoices i
             JOIN projects p ON p.id = i.project_id WHERE p.tender_id = t.id),
          (SELECT max(a.created_at) FROM crm_activities a WHERE a.tender_id = t.id)) AS at
          FROM tenders t WHERE t.company_id = ${companyId})
      UPDATE tenders t SET last_activity_at = d.at
        FROM d WHERE d.id = t.id AND d.at IS NOT NULL AND d.at <> t.last_activity_at
      RETURNING t.id`.execute(trx);
    return {
      won: won.rows.length,
      lost: lost.rows.length,
      closeDated: redated.rows.length,
      dated: dated.rows.length,
    };
  }

  /**
   * Archived supplier POs become live purchase orders: closed, fully received
   * and billed (they were settled outside the ERP), so they show on their
   * supplier, project and deal without touching stock or the ledger.
   */
  private async supplierPos(trx: Kysely<DB>, ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const docs = await trx
      .selectFrom('legacy_documents as l')
      .select([
        'l.id',
        'l.number',
        'l.supplier_id',
        'l.party_name',
        'l.project_ref',
        'l.currency',
        'l.net_amount',
        'l.vat_amount',
        'l.total_amount',
        'l.data',
        sql<string | null>`to_char(l.document_date, 'YYYY-MM-DD')`.as('date'),
      ])
      .where('l.company_id', '=', companyId)
      .where('l.document_type', '=', 'supplier_po')
      // The latest revision of each, not removed, not converted yet.
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('legacy_documents as n')
              .select('n.id')
              .whereRef('n.company_id', '=', 'l.company_id')
              .whereRef('n.document_type', '=', 'l.document_type')
              .whereRef('n.number', '=', 'l.number')
              .whereRef('n.revision', '>', 'l.revision'),
          ),
        ),
      )
      .where(sql<boolean>`COALESCE((l.data->>'voided')::boolean, false) = false`)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('migration_promotions as p')
              .select('p.id')
              .whereRef('p.source_id', '=', 'l.id')
              .where('p.target_type', '=', 'purchase_order'),
          ),
        ),
      )
      .orderBy('l.document_date')
      .execute();
    const warehouse = await trx
      .selectFrom('warehouses')
      .select('id')
      .where('company_id', '=', companyId)
      .orderBy('created_at')
      .executeTakeFirst();
    const rows: {
      number: string;
      supplier: string | null;
      project: string | null;
      deal: string | null;
      total: string | null;
      issue: string | null;
    }[] = [];
    let made = 0;
    let linked = 0;
    for (const d of docs) {
      const data = (d.data ?? {}) as Record<string, unknown>;
      const row = {
        number: d.number,
        supplier: d.party_name,
        project: null as string | null,
        deal: null as string | null,
        total: d.total_amount,
        issue: null as string | null,
      };
      rows.push(row);
      if (data.cancelled === true) {
        row.issue = 'Cancelled in the archive; not converted';
        continue;
      }
      if (!d.supplier_id) {
        row.issue = 'No supplier record; link the supplier in the archive first';
        continue;
      }
      if (!warehouse) {
        row.issue = 'No warehouse set up';
        continue;
      }
      const currency = (d.currency ?? 'AED').toUpperCase();
      const aed = currency === 'AED';
      // Its date; with none on file, 1 January of the year in its number (SHA-21-07).
      const year = /^SHA-(?:PO-)?(\d\d)-/i.exec(d.number)?.[1];
      const date = d.date ?? (year ? `20${year}-01-01` : null);
      if (!date) {
        row.issue = 'No date, and no year in the number; add the date in the archive';
        continue;
      }
      const rate = aed ? '1' : (await ratesOn(trx, companyId, { USD: '3.6725' }, date))[currency];
      if (!rate) {
        row.issue = `In ${currency} with no rate to AED on file; add one under Exchange rates`;
        continue;
      }
      // The amounts as the archive has them; a VAT that doesn't fit its net
      // (e.g. 700 net with a 17,000 total) is a keying error to fix there.
      // An import from abroad carries no UAE VAT unless the archive says so.
      const net = D(
        d.net_amount ??
          (d.total_amount
            ? aed
              ? D(d.total_amount).div(1.05)
              : D(d.total_amount).minus(d.vat_amount ?? 0)
            : 0),
      ).toDecimalPlaces(2);
      const vat = D(d.vat_amount ?? D(d.total_amount ?? net).minus(net)).toDecimalPlaces(2);
      const total = D(d.total_amount ?? net.plus(vat)).toDecimalPlaces(2);
      if (vat.lt(0) || (net.gt(0) && vat.gt(net.times('0.2'))) || (net.lte(0) && vat.gt(0))) {
        row.issue = `Net ${net.toFixed(2)}, VAT ${vat.toFixed(2)}, total ${total.toFixed(2)} don't fit together; correct it in the archive`;
        continue;
      }
      const clash = await trx
        .selectFrom('purchase_orders')
        .select('id')
        .where('company_id', '=', companyId)
        .where('number', '=', d.number)
        .executeTakeFirst();
      if (clash) {
        row.issue = 'Already a purchase order with this number; kept as it is';
        continue;
      }
      // The project or deal it was bought for: a quote number on it.
      const refs = [d.project_ref, data.project, data.link_basis, data.quotation]
        .filter((x): x is string => typeof x === 'string')
        .flatMap((x) => x.toUpperCase().match(/SHA-QT-\d\d-\d+/g) ?? []);
      let projectId: string | null = null;
      let salesOrderId: string | null = null;
      let tenderId: string | null = null;
      for (const ref of refs) {
        const hit = await trx
          .selectFrom('tender_bids as b')
          .innerJoin('tenders as t', 't.id', 'b.tender_id')
          .leftJoin('projects as p', 'p.tender_id', 't.id')
          .select([
            't.id as tender_id',
            't.deal_no',
            'p.id as project_id',
            'p.code',
            'p.sales_order_id',
          ])
          .where('b.company_id', '=', companyId)
          .where((eb) =>
            eb.or([eb('b.quote_number', '=', ref), eb('b.legacy_quote_number', '=', ref)]),
          )
          .executeTakeFirst();
        if (!hit) continue;
        tenderId = hit.tender_id;
        row.deal = String(hit.deal_no);
        if (hit.project_id) {
          projectId = hit.project_id;
          salesOrderId = hit.sales_order_id;
          row.project = hit.code;
        }
        break;
      }
      const description = String(
        data.project ?? data.description ?? 'As ordered before the ERP',
      ).slice(0, 500);
      const po = await trx
        .insertInto('purchase_orders')
        .values({
          company_id: companyId,
          number: d.number,
          status: 'closed',
          supplier_id: d.supplier_id,
          order_date: date,
          warehouse_id: warehouse.id,
          currency,
          fx_rate: rate,
          vat_rate: net.gt(0) ? vat.div(net).times(100).toDecimalPlaces(2).toFixed(2) : '0',
          incoterms: typeof data.incoterms === 'string' ? data.incoterms.slice(0, 200) : null,
          payment_terms:
            typeof data.payment_terms === 'string' ? data.payment_terms.slice(0, 500) : null,
          sales_order_id: salesOrderId,
          project_id: projectId,
          project_reference: refs[0] ?? null,
          subtotal: net.toFixed(2),
          vat_amount: vat.toFixed(2),
          total: total.toFixed(2),
          total_base: total.times(rate).toDecimalPlaces(2).toFixed(2),
          notes:
            'Issued before the ERP and settled outside it. Converted as history (no stock or ledger effect).',
          internal_notes:
            [
              typeof data.link_basis === 'string' ? `Bought for: ${data.link_basis}` : null,
              aed ? null : `AED at ${rate} per ${currency}, the rate on file for ${date}`,
              d.date ? null : 'Date unknown; 1 January of the year in the PO number',
            ]
              .filter(Boolean)
              .join('\n') || null,
          issued_at: new Date(`${date}T00:00:00Z`),
          created_by: ctx.user?.id ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('purchase_order_lines')
        .values({
          purchase_order_id: po.id,
          line_no: 1,
          description,
          quantity: '1',
          uom: 'lot',
          unit_price: net.toFixed(2),
          line_total: net.toFixed(2),
          received_qty: '1',
          billed_qty: '1',
        })
        .execute();
      await trx
        .insertInto('migration_promotions')
        .values({
          company_id: companyId,
          source_type: 'legacy_document',
          source_id: d.id,
          target_type: 'purchase_order',
          target_id: po.id,
          created_by: ctx.user?.id ?? null,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
      if (tenderId)
        await trx
          .updateTable('tenders')
          .set({
            last_activity_at: sql`GREATEST(last_activity_at, ${d.date ?? null}::timestamptz)`,
          })
          .where('id', '=', tenderId)
          .where(sql<boolean>`${d.date ?? null}::date IS NOT NULL`)
          .execute();
      made++;
      if (projectId || tenderId) linked++;
    }
    return { made, linked, rows };
  }
}
