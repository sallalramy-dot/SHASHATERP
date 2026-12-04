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

/**
 * The price basis of a tab: the one whose total matches what the customer
 * was quoted (the quote tab's total, else the ERP's recorded value), else
 * ex works, which is the sheet's "Total AED" column.
 */
function basisOf(t: SheetTab, quoted: Decimal | null): 'ex_works' | 'delivered' {
  const lines = t.lines.filter((l) => !l.discount_line);
  const ex = lines.reduce<Decimal | null>((s, l) => {
    const v = sheetAed(t, l, 'ex_works');
    return v === null ? s : D(s).plus(v);
  }, null);
  const del = lines.reduce<Decimal | null>((s, l) => {
    const v = sheetAed(t, l, 'delivered');
    return v === null ? s : D(s).plus(v);
  }, null);
  if (ex === null && del !== null) return 'delivered';
  if (ex === null || del === null || !quoted || quoted.lte(0)) return 'ex_works';
  const disc = t.lines
    .filter((l) => l.discount_line)
    .reduce((s, l) => s.plus(sheetAed(t, l, 'ex_works') ?? 0), D(0));
  return ex.plus(disc).minus(quoted).abs().lte(del.plus(disc).minus(quoted).abs())
    ? 'ex_works'
    : 'delivered';
}

export function costingToQuote(
  sheet: SheetData,
  current: {
    names: string[];
    quoted: (string | null)[];
    /** The price basis of options read from this workbook before: kept as it is. */
    bases?: ('ex_works' | 'delivered' | null)[];
  },
): ImportedQuote {
  const tabs = (sheet.options ?? []).filter((t) => t && Array.isArray(t.lines) && t.lines.length);
  const notes: string[] = [];
  const fxRates: Record<string, string> = {};
  for (const t of tabs) {
    if (t.usd_rate && !fxRates.USD) fxRates.USD = String(t.usd_rate);
    for (const [c, r] of Object.entries(t.fx ?? {}))
      if (fin(r) && !fxRates[c] && c !== 'AED') fxRates[c] = String(r);
  }
  const quoteTotals = (sheet.quote_tabs ?? []).map((q) => q.total).filter(fin);
  const options: OptionInput[] = [];
  const sheetNets: string[] = [];
  for (const [i, t] of tabs.entries()) {
    const recorded = current.quoted[i];
    const quoted =
      recorded && D(recorded).gt(0)
        ? D(recorded)
        : quoteTotals.length === tabs.length
          ? D(quoteTotals[i])
          : null;
    const basis = current.bases?.[i] ?? basisOf(t, quoted);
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
      const rate = rateToAed(t, cur);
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
      } else if (!rate) {
        notes.push(`${t.tab}: "${label}" has no price on the sheet`);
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
    if (!lines.length) {
      notes.push(`${t.tab}: no priced lines`);
      continue;
    }
    const discountPct =
      discount.gt(0) && subtotal.gt(0)
        ? discount.div(subtotal).times(100).toDecimalPlaces(6).toString()
        : '0';
    sheetNets.push(subtotal.minus(discount).toDecimalPlaces(2).toFixed(2));
    options.push({
      name:
        tabs.length === 1
          ? (current.names[0] ?? 'Base offer')
          : (current.names[i] && !/^Option [A-Z]$|^Base offer$/.test(current.names[i]!)
              ? current.names[i]!
              : t.tab
            ).slice(0, 200),
      priceBasis: basis,
      discountPct,
      discountLabel: discountLabels.length ? discountLabels.join('; ').slice(0, 200) : null,
      sections: [{ title: 'Scope of supply', priceDisplay: 'itemized', lines }],
    });
  }
  return { options, fxRates, sheetNets, notes };
}
