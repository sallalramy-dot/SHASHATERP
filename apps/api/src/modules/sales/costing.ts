import Decimal from 'decimal.js';

/**
 * The quotation costing engine, modelled on SHASHAT's costing sheet
 * (QT-571, "QT-502" tab). Per line:
 *
 *   discounted unit cost  = unit cost × (1 − supplier discount)          (col H)
 *   delivered unit cost   = discounted × (1 + shipping & duty estimate)   (col J)
 *   unit price ex works   = discounted ÷ (1 − margin)                     (col N)
 *   unit price delivered  = delivered  ÷ (1 − margin)                     (col O)
 *   … converted to the company currency with the quotation's rate      (cols R, S)
 *
 * Margin is a margin on the selling price (price = cost ÷ (1 − m)), not a
 * markup on cost, exactly as in the sheet. Per option:
 *
 *   COGS                  = Σ discounted cost × qty                       (K12)
 *   COGS delivered        = Σ delivered cost × qty                        (L12)
 *   subtotal              = Σ line totals at the option's price basis    (S9)
 *   project discount      = subtotal × discount %                         (D16)
 *   net                   = subtotal − discount                           (D17)
 *   VAT                   = net × VAT rate                                (D18)
 *   grand total           = net + VAT                                     (D19)
 *
 * A line can also be costed as a percentage of the option's ex-works COGS,
 * which is how the sheet prices an extended warranty (COGS × 9 % per year).
 *
 * All arithmetic is decimal. Unit costs keep full precision; each line total
 * is rounded to 2 decimals and the option totals are sums of rounded lines,
 * so the printed quotation always adds up.
 */

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export type PriceBasis = 'delivered' | 'ex_works';
export type CostMethod = 'manual' | 'percent_of_cogs';

export interface CostingLineInput {
  quantity: string;
  costMethod: CostMethod;
  /** manual: supplier unit cost in costCurrency. */
  unitCost: string;
  costCurrency: string;
  /** percent_of_cogs: percentage of the option's ex-works COGS (manual lines only). */
  costPercent?: string | null;
  supplierDiscountPct: string;
  shippingPct: string;
  marginPct: string;
  /** Selling unit price in the quotation currency, replacing the computed one. */
  unitPriceOverride?: string | null;
}

export interface CostingOptionInput {
  priceBasis: PriceBasis;
  discountPct: string;
  lines: CostingLineInput[];
}

export interface CostingContext {
  /** Quotation currency (the company currency). */
  currency: string;
  /** Rate to the quotation currency per foreign currency, e.g. { USD: '3.685' }. */
  fxRates: Record<string, string>;
  vatRate: string;
}

export interface CostedLine {
  fxRate: string;
  /** After supplier discount, quotation currency, per unit. */
  unitCostExWorks: string;
  /** Including the shipping & duty estimate, quotation currency, per unit. */
  unitCostDelivered: string;
  unitPriceExWorks: string;
  unitPriceDelivered: string;
  /** Unit price at the option's price basis, rounded to 2 decimals. */
  unitPrice: string;
  /** Cost at the option's price basis × quantity. */
  lineCost: string;
  lineTotal: string;
  marginPct: string | null;
}

export interface CostedOption {
  lines: CostedLine[];
  costExWorks: string;
  costDelivered: string;
  shippingEstimate: string;
  priceExWorks: string;
  priceDelivered: string;
  subtotal: string;
  discountAmount: string;
  netTotal: string;
  vatAmount: string;
  grandTotal: string;
  /** Cost at the price basis. */
  cost: string;
  profit: string;
  /** Profit ÷ net, after the project discount. */
  marginPct: string | null;
  /** 1 − COGS ÷ ex-works price, before discount (sheet M13). */
  marginExWorksPct: string | null;
  /** 1 − delivered COGS ÷ delivered price, before discount (sheet M14). */
  marginDeliveredPct: string | null;
}

export class CostingError extends Error {}

const D = (v: string | number | null | undefined) => new Decimal(v ?? 0);
const pct = (v: string | number | null | undefined) => D(v).div(100);
const money = (d: Decimal) => d.toDecimalPlaces(2).toFixed(2);
const precise = (d: Decimal) => d.toDecimalPlaces(6).toFixed(6);
const ratio = (num: Decimal, den: Decimal) =>
  den.isZero() ? null : num.div(den).times(100).toDecimalPlaces(4).toFixed(4);

export function fxRate(ctx: CostingContext, currency: string): Decimal {
  if (currency === ctx.currency) return new Decimal(1);
  const rate = ctx.fxRates[currency];
  if (rate === undefined || D(rate).lte(0)) {
    throw new CostingError(
      `No exchange rate from ${currency} to ${ctx.currency}. Add it to the quotation's rates.`,
    );
  }
  return D(rate);
}

export function costOption(option: CostingOptionInput, ctx: CostingContext): CostedOption {
  // Pass 1: discounted cost of manual lines, which is the base for
  // percentage-of-COGS lines (e.g. warranty extension).
  const baseCogs = option.lines.reduce((sum, l) => {
    if (l.costMethod !== 'manual' || D(l.unitCost).isZero()) return sum;
    const rate = fxRate(ctx, l.costCurrency);
    return sum.plus(
      D(l.unitCost)
        .times(rate)
        .times(D(1).minus(pct(l.supplierDiscountPct)))
        .times(l.quantity),
    );
  }, new Decimal(0));

  const lines: CostedLine[] = [];
  let costExWorks = new Decimal(0);
  let costDelivered = new Decimal(0);
  let priceExWorks = new Decimal(0);
  let priceDelivered = new Decimal(0);
  let subtotal = new Decimal(0);
  let cost = new Decimal(0);

  for (const l of option.lines) {
    const qty = D(l.quantity);
    if (qty.lte(0)) throw new CostingError('Quantity must be greater than zero');
    const margin = pct(l.marginPct);
    if (margin.gte(1)) throw new CostingError('Margin must be below 100 %');

    let rate: Decimal;
    let unitCost: Decimal;
    if (l.costMethod === 'percent_of_cogs') {
      rate = new Decimal(1);
      unitCost = baseCogs.times(pct(l.costPercent)).div(qty);
    } else {
      // A line with no cost needs no rate (a price typed in, a go-live stand-in).
      rate = D(l.unitCost).isZero() ? new Decimal(1) : fxRate(ctx, l.costCurrency);
      unitCost = D(l.unitCost).times(rate);
    }
    const discounted = unitCost.times(D(1).minus(pct(l.supplierDiscountPct)));
    const delivered = discounted.times(D(1).plus(pct(l.shippingPct)));
    let exWorksPrice = discounted.div(D(1).minus(margin));
    let deliveredPrice = delivered.div(D(1).minus(margin));

    if (l.unitPriceOverride !== null && l.unitPriceOverride !== undefined) {
      const override = D(l.unitPriceOverride);
      if (option.priceBasis === 'delivered') {
        deliveredPrice = override;
        exWorksPrice = Decimal.max(override.minus(delivered.minus(discounted)), 0);
      } else {
        exWorksPrice = override;
        deliveredPrice = override.plus(delivered.minus(discounted));
      }
    }

    const basisPrice = option.priceBasis === 'delivered' ? deliveredPrice : exWorksPrice;
    const basisCost = option.priceBasis === 'delivered' ? delivered : discounted;
    const lineTotal = basisPrice.times(qty).toDecimalPlaces(2);
    const lineCost = basisCost.times(qty);

    costExWorks = costExWorks.plus(discounted.times(qty));
    costDelivered = costDelivered.plus(delivered.times(qty));
    priceExWorks = priceExWorks.plus(exWorksPrice.times(qty));
    priceDelivered = priceDelivered.plus(deliveredPrice.times(qty));
    subtotal = subtotal.plus(lineTotal);
    cost = cost.plus(lineCost);

    lines.push({
      fxRate: rate.toString(),
      unitCostExWorks: precise(discounted),
      unitCostDelivered: precise(delivered),
      unitPriceExWorks: money(exWorksPrice),
      unitPriceDelivered: money(deliveredPrice),
      unitPrice: money(basisPrice),
      lineCost: money(lineCost),
      lineTotal: money(lineTotal),
      marginPct: ratio(lineTotal.minus(lineCost), lineTotal),
    });
  }

  const discountAmount = subtotal.times(pct(option.discountPct)).toDecimalPlaces(2);
  const net = subtotal.minus(discountAmount);
  const vat = net.times(pct(ctx.vatRate)).toDecimalPlaces(2);
  const profit = net.minus(cost);

  return {
    lines,
    costExWorks: money(costExWorks),
    costDelivered: money(costDelivered),
    shippingEstimate: money(costDelivered.minus(costExWorks)),
    priceExWorks: money(priceExWorks),
    priceDelivered: money(priceDelivered),
    subtotal: money(subtotal),
    discountAmount: money(discountAmount),
    netTotal: money(net),
    vatAmount: money(vat),
    grandTotal: money(net.plus(vat)),
    cost: money(cost),
    profit: money(profit),
    marginPct: ratio(profit, net),
    marginExWorksPct: ratio(priceExWorks.minus(costExWorks), priceExWorks),
    marginDeliveredPct: ratio(priceDelivered.minus(costDelivered), priceDelivered),
  };
}
