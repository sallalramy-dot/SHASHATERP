import Decimal from 'decimal.js';
import type { OptionInput, LineInput } from './quotations.service';

/**
 * Turns a SHASHAT costing workbook, as the ERP reads it (one entry per
 * costing tab, the sheet's own columns), into the options and lines of a
 * live quotation, so the quote can be edited in the ERP like any other.
 *
 * Inputs carry over as they are: quantity, unit cost in its currency,
 * supplier discount, shipping %, margin. The ERP prices a line the same way
 * the sheet does (discounted cost ÷ (1 − margin), plus shipping for
 * delivered prices, × the rate to AED); where the sheet's price differs
 * (a figure typed by hand, another rate) the sheet's price is kept as the
 * line's price override, so the quote's totals stay what was quoted.
 */

export interface SheetLine {
  model?: string | null;
  description?: string | null;
  client_description?: string | null;
  quantity?: number | null;
  unit_cost?: number | null;
  supplier_discount?: number | null;
  shipping_pct?: number | null;
  margin?: number | null;
  cost_currency?: string | null;
  total_cost?: number | null;
  total_aed?: number | null;
  total_aed_delivered?: number | null;
  total_price_exworks?: number | null;
  total_price_delivered?: number | null;
  unit_price_exworks?: number | null;
  unit_price_delivered?: number | null;
  discount_line?: boolean;
  [k: string]: unknown;
}
export interface SheetTab {
  tab: string;
  usd_rate?: number | null;
  fx?: Record<string, number> | null;
  lines: SheetLine[];
  [k: string]: unknown;
}
export interface SheetData {
  options?: SheetTab[];
  quote_tabs?: { tab: string; total?: number }[];
  net?: string | null;
  [k: string]: unknown;
}

export interface ImportedQuote {
  options: OptionInput[];
  fxRates: Record<string, string>;
  /** Net per option as the sheet has it (AED), to compare with the ERP's. */
  sheetNets: string[];
  notes: string[];
  /** Why the workbook was not taken in (the quote keeps what it has), or null. */
  held: string | null;
}

const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const tabCurrency = (t: SheetTab) => (t.usd_rate ? 'USD' : 'AED');
const rateToAed = (t: SheetTab, cur: string): number | null =>
  cur === 'AED' ? 1 : (t.fx?.[cur] ?? (cur === 'USD' ? (t.usd_rate ?? null) : null));
const pct = (v: number | null | undefined) =>
  D(v ?? 0)
    .times(100)
    .toDecimalPlaces(4)
    .toString();

/** The sheet's AED amount of a line at a price basis, or null when the sheet has none. */
function sheetAed(t: SheetTab, l: SheetLine, basis: 'ex_works' | 'delivered'): Decimal | null {
  const cur = (l.cost_currency ?? tabCurrency(t)).toUpperCase();
  const rate = rateToAed(t, cur);
  if (basis === 'ex_works') {
    if (fin(l.total_aed)) return D(l.total_aed);
    if (fin(l.total_price_exworks) && rate) return D(l.total_price_exworks).times(rate);
    return null;
  }
  if (fin(l.total_aed_delivered)) return D(l.total_aed_delivered);
  if (fin(l.total_price_delivered) && rate) return D(l.total_price_delivered).times(rate);
  return null;
}

interface TabResult {
  tab: string;
  option: OptionInput;
  net: Decimal;
  notes: string[];
}

/** One costing tab as a quote option at a price basis. */
function tabToOption(
  t: SheetTab,
  basis: 'ex_works' | 'delivered',
  fxRates: Record<string, string>,
  name: string,
): TabResult | null {
  const notes: string[] = [];
  const tabCur = tabCurrency(t);
  const lines: LineInput[] = [];
  let subtotal = D(0);
  let discount = D(0);
  const discountLabels: string[] = [];
  for (const [li, l] of t.lines.entries()) {
    const aed = sheetAed(t, l, basis);
    if (l.discount_line) {
      discount = discount.plus(D(aed ?? 0).abs());
      discountLabels.push(String(l.description ?? l.model ?? 'Discount'));
      continue;
    }
    const qty = fin(l.quantity) ? D(l.quantity) : D(0);
    const label = String(l.model ?? l.description ?? '').slice(0, 60);
    if (qty.lte(0)) {
      notes.push(`${t.tab}: "${label}" has no quantity on the sheet, left out`);
      continue;
    }
    let cur = (l.cost_currency ?? tabCur).toUpperCase();
    let unitCost = fin(l.unit_cost)
      ? D(l.unit_cost)
      : fin(l.total_cost)
        ? D(l.total_cost).div(qty)
        : D(0);
    const margin = Decimal.min(D(l.margin ?? 0), D('0.99'));
    const disc = D(l.supplier_discount ?? 0);
    const ship = D(l.shipping_pct ?? 0);
    // What the ERP would price it at, in AED, per unit.
    const erpRate = cur === 'AED' ? D(1) : fxRates[cur] ? D(fxRates[cur]) : null;
    let override: string | null = null;
    if (aed !== null) {
      const sheetUnit = aed.div(qty);
      const erpUnit = erpRate
        ? unitCost
            .times(erpRate)
            .times(D(1).minus(disc))
            .times(basis === 'delivered' ? D(1).plus(ship) : 1)
            .div(D(1).minus(margin))
        : null;
      if (!erpUnit || erpUnit.minus(sheetUnit).abs().gt('0.005'))
        override = sheetUnit.toDecimalPlaces(4).toString();
      subtotal = subtotal.plus(aed);
    } else {
      // No price on the sheet for this basis: it was not in what was quoted,
      // so it is not priced from its cost either (the totals stay the sheet's).
      override = '0';
      notes.push(`${t.tab}: "${label}" has no price on the sheet; priced at 0`);
    }
    if (cur !== 'AED' && !fxRates[cur]) {
      // No rate to AED anywhere on the sheet: the cost can't be converted, the price stays.
      notes.push(`${t.tab}: "${label}" costed in ${cur} with no rate to AED; cost left at 0`);
      cur = 'AED';
      unitCost = D(0);
    }
    lines.push({
      model: l.model ? String(l.model).slice(0, 200) : null,
      description: String(l.description ?? l.model ?? 'Item'),
      clientReference: l.client_description ? String(l.client_description).slice(0, 200) : null,
      quantity: qty.toString(),
      uom: 'EA',
      costMethod: 'manual',
      unitCost: unitCost.toDecimalPlaces(6).toString(),
      costCurrency: cur,
      supplierDiscountPct: pct(disc.toNumber()),
      shippingPct: pct(ship.toNumber()),
      marginPct: pct(margin.toNumber()),
      unitPriceOverride: override,
      sourceRef: li,
    });
  }
  if (!lines.length) return null;
  const discountPct =
    discount.gt(0) && subtotal.gt(0)
      ? discount.div(subtotal).times(100).toDecimalPlaces(6).toString()
      : '0';
  return {
    tab: t.tab,
    net: subtotal.minus(discount).toDecimalPlaces(2),
    notes,
    option: {
      name: name.slice(0, 200),
      priceBasis: basis,
      discountPct,
      discountLabel: discountLabels.length ? discountLabels.join('; ').slice(0, 200) : null,
      sourceTab: t.tab,
      sections: [{ title: 'Scope of supply', priceDisplay: 'itemized', lines }],
    },
  };
}

/** The running number of a quote reference (SHA-QT-22-551, QT-551, QT 551 → "551"). */
function runningNo(s: string): string | null {
  const m = /QT[\s_-]*(?:\d\d-)?(\d{3,})/i.exec(s);
  return m ? String(Number(m[1])) : null;
}

export interface CurrentOption {
  name: string;
  /** Net of the option as quoted (what the customer saw). */
  quoted: string | null;
  basis: 'ex_works' | 'delivered';
  /** The workbook tab it was read from before, if any. */
  sourceTab: string | null;
}

/**
 * The quote options a workbook gives, or why it gives none.
 *
 * match (first read): many workbooks were copied from an older quote and
 * still carry its tabs, so a tab is taken only when its total matches what
 * the option was quoted at (within `tolerance`); a quote whose options don't
 * all find their tab is held for review and keeps what it has.
 *
 * sync (a later save in Excel): each option follows the tab it was read
 * from, by name.
 */
export function costingToQuote(
  sheet: SheetData,
  current: CurrentOption[],
  mode: 'match' | 'sync',
  // A quote's price is what the customer saw: a tab must give it to the dirham.
  tolerance: (quoted: Decimal) => Decimal = () => new Decimal(1),
  quoteNumber?: string,
): ImportedQuote {
  const tabs = (sheet.options ?? []).filter((t) => t && Array.isArray(t.lines) && t.lines.length);
  const fxRates: Record<string, string> = {};
  for (const t of tabs) {
    if (t.usd_rate && !fxRates.USD) fxRates.USD = String(t.usd_rate);
    for (const [c, r] of Object.entries(t.fx ?? {}))
      if (fin(r) && !fxRates[c] && c !== 'AED') fxRates[c] = String(r);
  }
  const held = (reason: string): ImportedQuote => ({
    options: [],
    fxRates,
    sheetNets: [],
    notes: [],
    held: reason,
  });
  if (!tabs.length) return held('The workbook has no costing tab with lines');
  const picked: TabResult[] = [];
  if (mode === 'sync') {
    for (const o of current) {
      const t = tabs.find((x) => x.tab === o.sourceTab);
      if (!t) return held(`The workbook no longer has the tab "${o.sourceTab ?? o.name}"`);
      const r = tabToOption(t, o.basis, fxRates, o.name);
      if (!r) return held(`Tab "${t.tab}" has no priced lines`);
      picked.push(r);
    }
  } else {
    const used = new Set<string>();
    const misses: string[] = [];
    for (const o of current) {
      const q = o.quoted ? D(o.quoted) : D(0);
      if (q.lte(0)) {
        misses.push(`${o.name}: quoted at 0, no total to match a tab against`);
        continue;
      }
      let best: TabResult | null = null;
      for (const t of tabs) {
        if (used.has(t.tab)) continue;
        for (const b of ['ex_works', 'delivered'] as const) {
          const r = tabToOption(t, b, fxRates, o.name);
          if (!r) continue;
          const off = r.net.minus(q).abs();
          if (off.lte(tolerance(q)) && (!best || off.lt(best.net.minus(q).abs()))) best = r;
        }
      }
      if (!best) {
        const nets = tabs
          .map((t) => tabToOption(t, 'ex_works', fxRates, t.tab))
          .filter((r): r is TabResult => !!r)
          .map((r) => `${r.tab} ${r.net.toFixed(2)}`);
        misses.push(`${o.name}: quoted ${q.toFixed(2)}; no tab matches (${nets.join(', ')})`);
        continue;
      }
      used.add(best.tab);
      picked.push(best);
    }
    if (misses.length) return held(misses.join('; '));
    // A tab named after another quote: the workbook was likely copied from it.
    const own = quoteNumber ? runningNo(quoteNumber) : null;
    for (const r of picked) {
      const other = runningNo(r.tab);
      if (own && other && other !== own)
        r.notes.push(
          `Tab "${r.tab}" is named after QT-${other}: the workbook may be a copy of that quote; check it`,
        );
    }
  }
  return {
    options: picked.map((r) => r.option),
    fxRates,
    sheetNets: picked.map((r) => r.net.toFixed(2)),
    notes: picked.flatMap((r) => r.notes),
    held: null,
  };
}

/** Each costing tab's total (AED, ex works and delivered), for a person to pick from. */
export function tabNets(sheet: SheetData) {
  const tabs = (sheet.options ?? []).filter((t) => t && Array.isArray(t.lines) && t.lines.length);
  const fxRates: Record<string, string> = {};
  for (const t of tabs) if (t.usd_rate && !fxRates.USD) fxRates.USD = String(t.usd_rate);
  const net = (t: SheetTab, b: 'ex_works' | 'delivered') =>
    t.lines.some((l) => !l.discount_line && sheetAed(t, l, b) !== null)
      ? (tabToOption(t, b, fxRates, t.tab)?.net.toFixed(2) ?? null)
      : null;
  return tabs.map((t) => ({
    tab: t.tab,
    ex_works: net(t, 'ex_works'),
    delivered: net(t, 'delivered'),
  }));
}
