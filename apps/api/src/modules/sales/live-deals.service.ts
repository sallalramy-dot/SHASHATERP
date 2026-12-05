import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { GoLiveService } from '../tenders/go-live.service';
import { ratesOn } from '../fx/fx.service';
import { execFile } from 'node:child_process';
import { resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { APP_CONFIG, type AppConfig } from '../../config/config';
import { linkProducts, QuotationsService } from './quotations.service';
import { parseQuotePdf, pdfToSections, type PdfQuote } from './quote-pdf-import';

/**
 * Live deals (Rami, 2026-12-04): every deal carried over from before the ERP
 * runs as a live ERP record, mapped across the modules.
 *
 *  1. History: deals outside the go-live window become live too (opportunity,
 *     quotes, and for a won one its sales order, project, invoices and
 *     receipts), closed as won or lost, with no ledger effect.
 *  2. Quotes: every quote that still has the one-line stand-in from go-live
 *     gets its real options and lines from its costing workbook, and is
 *     linked to the workbook (Open in Excel, two-way sync); failing that,
 *     the items of its archived quote PDF.
 *  3. Deals: status, winner and last activity follow their quotes and orders,
 *     so the pipeline and the one-year expiry see the real dates.
 *  4. Supplier POs: the archived ones become live purchase orders (closed,
 *     received, no stock or ledger effect), linked to their project or deal.
 *
 * It runs once and can run again: each step only takes what is not live yet.
 * A dry run does all of it in a transaction that is rolled back.
 */

/** The reading of quote PDFs: an option read by an earlier one is read again (until checked). */
const PDF_READ = 3;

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
  /** Lines from a tab that differs from what was quoted: what a person should check. */
  review?: string | null;
  notes: string[];
}

@Injectable()
export class LiveDealsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly goLive: GoLiveService,
    private readonly quotations: QuotationsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async run(
    ctx: RequestContext,
    opts: { dryRun: boolean; quotedNets?: { quote: string; option: string; net: string }[] },
  ) {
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
        const pdfs = await this.fillFromPdfs(trx, ctx.companyId!, opts.quotedNets ?? []);
        const linked = await this.linkAllProducts(trx, ctx.companyId!);
        const orders = await this.orderLines(trx, ctx.companyId!);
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
            quotes_filled_to_check: quotes.filter((q) => q.review).length,
            quotes_from_pdf: pdfs.rows.filter((r) => r.filled).length,
            quotes_from_pdf_priced: pdfs.rows.filter((r) => r.filled === 'priced').length,
            quotes_without_items: pdfs.withoutItems,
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
            quote_lines_with_product: linked,
            orders_itemised: orders.filter((o) => o.itemised).length,
            orders_kept: orders.filter((o) => !o.itemised).length,
          },
          history: { skipped: history.skipped, rows: history.rows },
          quotes,
          pdf_quotes: pdfs.rows,
          purchase_orders: purchaseOrders.rows,
          orders,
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
      // First the workbook as it is (a tab at the quoted price to the dirham);
      // failing that, the closest tabs, the quoted price kept, flagged to check.
      let r = await this.tryCosting(trx, q.id, sheet, 'match');
      if (!r.applied) {
        const b = await this.tryCosting(trx, q.id, sheet, 'bridge');
        if (b.applied) r = b;
        else r = { ...r, held: `${r.held}. Closest tabs: ${b.held}` };
      }
      const before = r.before[0] ?? '0';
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
      const first = r.optionIndex.indexOf(0);
      const after = r.after[0] ?? '0';
      rows.push({
        ...base,
        before,
        after,
        sheet: first >= 0 ? (r.sheetNets[first] ?? null) : null,
        difference: D(after).minus(before).toFixed(2),
        review: r.review,
        notes: r.notes,
      });
    }
    return rows;
  }

  /**
   * Apply a workbook to a quote; put the quote back as it was unless every
   * option it filled comes out at its target (what was quoted, VAT taken
   * out where the one-line quote held the total with VAT) to the dirham.
   */
  private async tryCosting(
    trx: Kysely<DB>,
    id: string,
    sheet: { id: string; data: unknown; source_path: string | null },
    mode: 'match' | 'bridge',
  ) {
    await sql`SAVEPOINT live_quote`.execute(trx);
    const r = await this.quotations.applyCosting(trx, id, sheet, mode);
    if (r.applied) {
      const off = r.optionIndex.map((ti, k) =>
        D(r.after[ti] ?? 0)
          .minus(r.quotedNets?.[k] ?? r.before[ti] ?? 0)
          .abs(),
      );
      if (off.some((x) => x.gt(1))) {
        await sql`ROLLBACK TO SAVEPOINT live_quote`.execute(trx);
        await sql`RELEASE SAVEPOINT live_quote`.execute(trx);
        return {
          applied: false as const,
          before: r.before,
          held: `The workbook lines price at ${r.optionIndex.map((ti) => r.after[ti]).join(', ')} in the ERP against ${(r.quotedNets ?? r.before).join(', ')} quoted`,
        };
      }
    }
    await sql`RELEASE SAVEPOINT live_quote`.execute(trx);
    return r;
  }

  /** The text of an archived PDF (`pdftotext -table`, or -layout where -table is not known). */
  async readPdfText(sourcePath: string): Promise<string | null> {
    const root = this.config.MIGRATION_SOURCE_ROOT;
    if (!root) return null;
    const base = resolve(root);
    const full = resolve(base, sourcePath);
    if (!full.startsWith(base + sep)) return null;
    const run = promisify(execFile);
    for (const mode of ['-table', '-layout'])
      try {
        const r = await run(this.config.PDFTOTEXT, [mode, '-enc', 'UTF-8', full, '-'], {
          maxBuffer: 20 * 1024 * 1024,
          timeout: 60_000,
        });
        if (r.stdout.trim()) return r.stdout;
      } catch {
        // xpdf has -table, poppler has not: try the next mode.
      }
    return null;
  }

  /**
   * Quote options still on their go-live stand-in (no workbook to give them
   * lines) get the items of the archived quote PDF: model, description,
   * quantity, and the prices it prints. The quoted price stays the price:
   * where the PDF's items total within 10% of it, the gap is a discount or
   * an adjustment line; further apart, the items are listed unpriced with
   * the quoted price on a line of its own. Either way the quote is flagged
   * for a person to check. Quotes left with no item details are flagged too.
   */
  private async fillFromPdfs(
    trx: Kysely<DB>,
    companyId: string,
    quotedNets: { quote: string; option: string; net: string }[],
  ) {
    const options = await trx
      .selectFrom('quotations as q')
      .innerJoin('quotation_options as o', 'o.quotation_id', 'q.id')
      .innerJoin('quotation_sections as s', 's.option_id', 'o.id')
      .innerJoin('quotation_lines as l', 'l.section_id', 's.id')
      .select(['q.id', 'q.number', 'q.status', 'o.id as option_id', 'o.name', 'o.net_total'])
      .select(sql<boolean>`bool_and(l.stand_in)`.as('stand_in'))
      .where('q.company_id', '=', companyId)
      .where('q.status', 'not in', ['superseded', 'cancelled'])
      .groupBy([
        'q.id',
        'q.number',
        'q.status',
        'q.lines_review',
        'q.lines_checked_at',
        'o.id',
        'o.name',
        'o.net_total',
        'o.sort',
        'o.source_tab',
        'o.pdf_read',
      ])
      // Still on the stand-in; or read from the PDF by an earlier run and not
      // yet checked or corrected by a person (read again with what was learnt since).
      .having((eb) =>
        eb.or([
          sql<boolean>`bool_and(l.stand_in)`,
          eb.and([
            eb('o.source_tab', 'is', null),
            // Read by an earlier reading of the PDF (none recorded before the first one).
            eb.or([eb('o.pdf_read', 'is', null), eb('o.pdf_read', '<', PDF_READ)]),
            eb('q.lines_checked_at', 'is', null),
            eb('q.status', 'in', ['sent', 'accepted', 'declined']),
            sql<boolean>`strpos(q.lines_review, o.name || ': items read from the archived quote PDF') > 0`,
            sql<boolean>`NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.entity_id = q.id::text AND a.action = 'quotation.line_details')`,
          ]),
        ]),
      )
      .orderBy('q.number')
      .orderBy('o.sort')
      .execute();
    const byQuote = new Map<string, typeof options>();
    for (const o of options) byQuote.set(o.id, [...(byQuote.get(o.id) ?? []), o]);
    const rows: {
      number: string;
      status: string;
      option: string | null;
      filled: 'priced' | 'unpriced' | null;
      note: string;
    }[] = [];
    const VAT = D('1.05');
    for (const [id, found] of byQuote) {
      // An option read before is read again on its own; the stand-ins wait for the next run.
      const again = found.filter((o) => !o.stand_in);
      const opts = again.length ? again.slice(0, 1) : found;
      const number = opts[0]!.number;
      const status = opts[0]!.status;
      const skip = (note: string) =>
        rows.push({ number, status, option: null, filled: null, note });
      const doc = await trx
        .selectFrom('legacy_documents')
        .select(['source_path'])
        .where('company_id', '=', companyId)
        .where('document_type', '=', 'quotation')
        .where('number', '=', number)
        .where('source_path', 'is not', null)
        .orderBy('revision', 'desc')
        .executeTakeFirst();
      if (!doc?.source_path) {
        skip('no archived quote PDF');
        continue;
      }
      const text = await this.readPdfText(doc.source_path);
      const pdf: PdfQuote | null = text ? parseQuotePdf(text) : null;
      if (!pdf) {
        skip(text ? 'no item table found in the PDF' : 'the PDF could not be read');
        continue;
      }
      // The option the PDF is: its items' total at the quoted net, or at the
      // net of a quote that held the total with VAT; else, for a quote of one
      // option, that option.
      const total = pdf.itemsTotal;
      type Pick = { o: (typeof opts)[number]; target: Decimal; gap: Decimal; vat: boolean };
      let pick: Pick | null = null;
      if (total.gt(0) && !again.length)
        for (const o of opts) {
          const q = D(o.net_total);
          if (q.lte(0)) continue;
          const ex = q.div(VAT).toDecimalPlaces(2);
          const gap = total.minus(q).abs().div(q);
          const vatGap = total.minus(ex).abs().div(ex);
          const c: Pick =
            vatGap.lte('0.005') && vatGap.lt(gap)
              ? { o, target: ex, gap: vatGap, vat: true }
              : { o, target: q, gap, vat: false };
          if (!pick || c.gap.lt(pick.gap)) pick = c;
        }
      if (again.length) {
        // Read again: at the net it was quoted at (given when an earlier reading moved it).
        const given = quotedNets.find((x) => x.quote === number && x.option === again[0]!.name);
        const q = D(given?.net ?? again[0]!.net_total);
        pick = {
          o: again[0]!,
          target: q,
          gap: q.gt(0) ? total.minus(q).abs().div(q) : D(1),
          vat: false,
        };
      }
      const priced = !!pick && pick.gap.lte('0.1') && pdf.currency === 'AED';
      if (!priced) {
        const only = opts.length === 1 ? opts[0]! : null;
        if (!only) {
          skip(
            `the PDF's items (${total.toFixed(2)}) match none of its ${opts.length} options closely enough to tell which it is`,
          );
          continue;
        }
        pick = { o: only, target: D(only.net_total), gap: D(0), vat: false };
      }
      const p = pick!;
      const sections = pdfToSections(pdf, priced, p.target);
      let discountPct = '0';
      let discountLabel: string | null = null;
      const notes: string[] = [];
      const name = p.o.name;
      if (p.vat)
        notes.push(
          `${name}: the one-line quote held ${D(p.o.net_total).toFixed(2)}, which is the total with VAT; net corrected to ${p.target.toFixed(2)}`,
        );
      if (priced) {
        const sub = sections
          .flatMap((s) => s.lines)
          .reduce(
            (a, l) => a.plus(D(l.unitPriceOverride).times(l.quantity).toDecimalPlaces(2)),
            D(0),
          );
        const diff = sub.minus(p.target);
        // Down to the quoted net: a discount (its % rounded up, the cents back on
        // an adjustment line, as the % is kept to four places), or an adjustment up.
        // Cents apart (the PDF's rounding): taken on the last priced item, so the
        // option lands on the quoted net to the fils.
        if (diff.abs().gte('0.005') && diff.abs().lte(1)) {
          const last = sections
            .flatMap((x) => x.lines)
            .filter((l) => D(l.unitPriceOverride).gt(0))
            .pop();
          if (last)
            last.unitPriceOverride = D(last.unitPriceOverride)
              .times(last.quantity)
              .minus(diff)
              .div(last.quantity)
              .toDecimalPlaces(4)
              .toString();
        }
        let adjust = diff.abs().lte(1) ? D(0) : diff.neg();
        if (diff.gt(1)) {
          const pct = diff.div(sub).times(100).toDecimalPlaces(4, Decimal.ROUND_UP);
          discountPct = pct.toString();
          discountLabel = 'Difference to the quoted price';
          const keep = D(1).minus(pct.div(100));
          adjust = p.target.div(keep).minus(sub).toDecimalPlaces(2);
        }
        if (adjust.gte('0.01'))
          sections[sections.length - 1]!.lines.push({
            model: null,
            description: 'Adjustment to the quoted price (from the archived quote)',
            quantity: '1',
            uom: 'LOT',
            costMethod: 'manual',
            unitCost: '0',
            costCurrency: 'AED',
            supplierDiscountPct: '0',
            shippingPct: '0',
            marginPct: '0',
            unitPriceOverride: adjust.toFixed(2),
            sourceRef: null,
          });
        notes.push(
          `${name}: items read from the archived quote PDF, which prices them at ${sub.toFixed(2)} against ${p.target.toFixed(2)} quoted${diff.abs().gt(1) ? ` (shown as ${diff.gt(0) ? 'a discount' : 'an adjustment line'})` : ''}`,
        );
      } else
        notes.push(
          pdf.currency === 'USD'
            ? `${name}: items read from the archived quote PDF, which is in USD (${total.toFixed(2)}); the quote keeps ${p.target.toFixed(2)} as one price: check the currency`
            : `${name}: items read from the archived quote PDF, listed without prices; the PDF totals ${total.toFixed(2)} but the quote records ${p.target.toFixed(2)}: check which is right`,
        );
      await sql`SAVEPOINT pdf_quote`.execute(trx);
      let nets: { id: string; net: string }[];
      try {
        nets = await this.quotations.applyPdfLines(
          trx,
          id,
          p.o.option_id,
          { discountPct, discountLabel, sections },
          notes.join('; '),
          name,
          PDF_READ,
        );
      } catch (e) {
        // One quote that can't be costed is listed, not the end of the run.
        await sql`ROLLBACK TO SAVEPOINT pdf_quote`.execute(trx);
        await sql`RELEASE SAVEPOINT pdf_quote`.execute(trx);
        skip(`could not be costed: ${(e as Error).message}`);
        continue;
      }
      const got = nets.find((n) => n.id === p.o.option_id)?.net ?? '0';
      if (D(got).minus(p.target).abs().gt(1)) {
        await sql`ROLLBACK TO SAVEPOINT pdf_quote`.execute(trx);
        await sql`RELEASE SAVEPOINT pdf_quote`.execute(trx);
        skip(
          `the PDF's items price at ${got} in the ERP against ${p.target.toFixed(2)}: kept as it was`,
        );
        continue;
      }
      await sql`RELEASE SAVEPOINT pdf_quote`.execute(trx);
      // An order that took this option's items from an earlier reading takes them again.
      if (again.length)
        await trx
          .updateTable('sales_order_lines')
          .set({ stand_in: true })
          .where('sales_order_id', 'in', (eb) =>
            eb
              .selectFrom('sales_orders')
              .select('id')
              .where('quotation_option_id', '=', p.o.option_id)
              .where('notes', 'like', 'Converted from the pre-ERP records%')
              .where('status', '!=', 'cancelled'),
          )
          .execute();
      rows.push({
        number,
        status,
        option: name,
        filled: priced ? 'priced' : 'unpriced',
        note: notes.join('; '),
      });
    }
    // Whatever is still one line is listed for a person, saying so.
    const left = await trx
      .selectFrom('quotations as q')
      .select('q.id')
      .where('q.company_id', '=', companyId)
      .where('q.status', 'not in', ['superseded', 'cancelled'])
      .where('q.lines_review', 'is', null)
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom('quotation_lines as l')
            .innerJoin('quotation_sections as s', 's.id', 'l.section_id')
            .innerJoin('quotation_options as o', 'o.id', 's.option_id')
            .select('l.id')
            .whereRef('o.quotation_id', '=', 'q.id')
            .where('l.stand_in', '=', true),
        ),
      )
      .execute();
    for (const q of left)
      await this.quotations.addReview(
        trx,
        q.id,
        'Item details are not on file: the quote keeps one line with the quoted price; see the archived quote',
      );
    const withoutItems = await trx
      .selectFrom('quotations as q')
      .select((eb) => eb.fn.count<string>('q.id').distinct().as('n'))
      .innerJoin('quotation_options as o', 'o.quotation_id', 'q.id')
      .innerJoin('quotation_sections as s', 's.option_id', 'o.id')
      .innerJoin('quotation_lines as l', 'l.section_id', 's.id')
      .where('q.company_id', '=', companyId)
      .where('q.status', 'not in', ['superseded', 'cancelled'])
      .where('l.stand_in', '=', true)
      .executeTakeFirstOrThrow();
    return { rows, withoutItems: Number(withoutItems.n) };
  }

  /** Quote lines whose model is a product's SKU get that product; how many lines have one. */
  private async linkAllProducts(trx: Kysely<DB>, companyId: string) {
    const quotes = await trx
      .selectFrom('quotations')
      .select('id')
      .where('company_id', '=', companyId)
      .where('status', 'not in', ['superseded', 'cancelled'])
      .execute();
    for (const q of quotes) await linkProducts(trx, q.id);
    const r = await trx
      .selectFrom('quotation_lines as l')
      .innerJoin('quotation_sections as s', 's.id', 'l.section_id')
      .innerJoin('quotation_options as o', 'o.id', 's.option_id')
      .innerJoin('quotations as q', 'q.id', 'o.quotation_id')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('q.company_id', '=', companyId)
      .where('q.status', 'not in', ['superseded', 'cancelled'])
      .where('l.product_id', 'is not', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * Orders carried over from before the ERP hold one line per customer PO.
   * Where the accepted quote now has its real lines and the order's value is
   * that option's, the order takes the quote's items (model, product,
   * quantity, price), as an order made in the ERP would.
   */
  private async orderLines(trx: Kysely<DB>, companyId: string) {
    const orders = await trx
      .selectFrom('sales_orders as so')
      .innerJoin('quotation_options as o', 'o.id', 'so.quotation_option_id')
      .select([
        'so.id',
        'so.number',
        'so.quotation_id',
        'so.net_total',
        'so.status',
        'o.id as option_id',
        'o.net_total as option_net',
        'o.price_basis',
      ])
      .where('so.company_id', '=', companyId)
      .where('so.status', '!=', 'cancelled')
      .where('so.notes', 'like', 'Converted from the pre-ERP records%')
      .orderBy('so.number')
      .execute();
    // Every table that points at an order line: such a line can't be replaced.
    const refs = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_name = 'sales_order_line_id'`.execute(trx);
    const rows: { order: string; itemised: boolean; why: string }[] = [];
    for (const so of orders) {
      const lines = await trx
        .selectFrom('sales_order_lines')
        .select(['id', 'description', 'quantity', 'invoiced_qty', 'delivered_qty', 'stand_in'])
        .where('sales_order_id', '=', so.id)
        .execute();
      // Only the go-live stand-ins; an order already itemised is left alone.
      if (
        !lines.length ||
        !lines.every(
          (l) =>
            l.stand_in ||
            /^(Customer PO |Invoiced beyond the POs on file$|As ordered and invoiced$)/.test(
              l.description,
            ),
        )
      )
        continue;

      const items = await trx
        .selectFrom('quotation_lines as l')
        .innerJoin('quotation_sections as s', 's.id', 'l.section_id')
        .select([
          's.title',
          'l.product_id',
          'l.model',
          'l.description',
          'l.quantity',
          'l.uom',
          'l.unit_price',
          'l.line_total',
          'l.unit_cost_ex_works',
          'l.unit_cost_delivered',
          'l.line_cost',
          'l.stand_in',
        ])
        .where('s.option_id', '=', so.option_id)
        .orderBy('s.sort')
        .orderBy('l.sort')
        .execute();
      const keep = (why: string) => rows.push({ order: so.number, itemised: false, why });
      // The accepted option has no items yet: nothing to take.
      if (items.length && items.every((l) => l.stand_in)) continue;
      if (!items.length) {
        keep('the accepted option has no lines');
        continue;
      }
      // Within 1% (a rounded PO, a small change): the items stand, the PO's value with them.
      const apart = D(so.net_total).minus(so.option_net);
      if (apart.abs().gt(1) && apart.abs().gt(D(so.option_net).times('0.01'))) {
        keep(
          `order value ${so.net_total} is not the accepted option's ${so.option_net} (the POs differ from the quote): keeps its PO lines`,
        );
        continue;
      }
      const full = lines.every((l) => D(l.invoiced_qty).gte(l.quantity));
      const none = lines.every((l) => D(l.invoiced_qty).lte(0) && D(l.delivered_qty).lte(0));
      if (!full && !none) {
        keep('part invoiced: keeps its PO lines');
        continue;
      }
      let used = false;
      for (const t of refs.rows) {
        const hit = await sql<{ n: number }>`
          SELECT 1 AS n FROM ${sql.table(t.table_name)}
          WHERE sales_order_line_id = ANY(${lines.map((l) => l.id)}::uuid[]) LIMIT 1`.execute(trx);
        if (hit.rows.length) used = true;
      }
      if (used) {
        keep('its lines are used by other documents: keeps its PO lines');
        continue;
      }
      await trx.deleteFrom('sales_order_lines').where('sales_order_id', '=', so.id).execute();
      // Ordered above the quote: the difference is a line of its own.
      const extra = apart.gt('0.005')
        ? [
            {
              title: items[items.length - 1]!.title,
              product_id: null,
              model: null,
              description: 'Adjustment to the ordered value (customer PO)',
              quantity: '1',
              uom: 'LOT',
              unit_price: apart.toFixed(2),
              line_total: apart.toFixed(2),
              unit_cost_ex_works: '0',
              unit_cost_delivered: '0',
              line_cost: '0',
              stand_in: false,
            },
          ]
        : [];
      const all = [...items, ...extra];
      await trx
        .insertInto('sales_order_lines')
        .values(
          all.map((l, i) => ({
            sales_order_id: so.id,
            line_no: (i + 1) * 10,
            section_title: l.title,
            product_id: l.product_id,
            model: l.model,
            description: l.description,
            quantity: l.quantity,
            uom: l.uom,
            unit_price: l.unit_price,
            line_total: l.line_total,
            unit_cost:
              so.price_basis === 'delivered' ? l.unit_cost_delivered : l.unit_cost_ex_works,
            line_cost: l.line_cost,
            delivered_qty: full ? l.quantity : '0',
            invoiced_qty: full ? l.quantity : '0',
            stand_in: l.stand_in,
          })),
        )
        .execute();
      // The order's value stands (its invoices are on it): ordered below the quote sits in its discount.
      const sum = all.reduce((a, l) => a.plus(l.line_total), D(0));
      await trx
        .updateTable('sales_orders')
        .set({
          subtotal: sum.toFixed(2),
          discount_amount: Decimal.max(sum.minus(so.net_total), 0).toFixed(2),
          updated_at: new Date(),
        })
        .where('id', '=', so.id)
        .execute();
      rows.push({
        order: so.number,
        itemised: true,
        why: `${items.length} lines from the accepted quote${extra.length ? `, plus ${apart.toFixed(2)} ordered above it` : ''}`,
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
