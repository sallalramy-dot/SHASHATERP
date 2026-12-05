import { costOption, CostingError, type CostingLineInput } from './costing';

const ctx = { currency: 'AED', fxRates: { USD: '3.685' }, vatRate: '5' };
const usd = (unitCost: string, marginPct: string, extra: Partial<CostingLineInput> = {}) => ({
  quantity: '1',
  costMethod: 'manual' as const,
  unitCost,
  costCurrency: 'USD',
  supplierDiscountPct: '0',
  shippingPct: '20',
  marginPct,
  ...extra,
});

/** QT-571 Option 1 ("QT-502" tab): 6x6 P1.8 mm LawnLED video wall. */
const qt571Option1 = [
  usd('9090.3384', '55'), // LawnLED-P1.8S-IN-COB-H, 7.29 m² × USD 1,246.96
  usd('1000', '52'), // Cabling 1.8 PP
  usd('1045', '52'), // LED wall mount
  usd('1045', '52'), // Surrounding frame
  usd('1818.06768', '52'), // Spare parts (F3 × 0.2)
];

describe('costing engine (QT-571 sheet)', () => {
  it('reproduces the sheet line by line', () => {
    const r = costOption({ priceBasis: 'delivered', discountPct: '10', lines: qt571Option1 }, ctx);
    // Column S (delivered price in AED), rounded to fils
    expect(r.lines.map((l) => l.lineTotal)).toEqual([
      '89327.73',
      '9212.50',
      '9627.06',
      '9627.06',
      '16748.95',
    ]);
    // J3 × rate: delivered unit cost of the LED wall
    expect(r.lines[0].unitCostDelivered).toBe(String((10908.40608 * 3.685).toFixed(6)));
  });

  it('reproduces the quotation totals: discount, VAT, grand total', () => {
    const r = costOption({ priceBasis: 'delivered', discountPct: '10', lines: qt571Option1 }, ctx);
    expect(r.subtotal).toBe('134543.30'); // sheet S9 134,543.2988
    expect(r.discountAmount).toBe('13454.33'); // D16
    expect(r.netTotal).toBe('121088.97'); // D17
    expect(r.vatAmount).toBe('6054.45'); // D18
    expect(r.grandTotal).toBe('127143.42'); // D19 127,143.4174
  });

  it('reproduces COGS and the gross margins', () => {
    const r = costOption({ priceBasis: 'delivered', discountPct: '0', lines: qt571Option1 }, ctx);
    expect(r.costExWorks).toBe('51584.13'); // K12 13,998.41 USD × 3.685
    expect(r.costDelivered).toBe('61900.95'); // L12 16,798.09 USD × 3.685
    expect(r.shippingEstimate).toBe('10316.83'); // I12 × rate
    expect(r.marginExWorksPct).toBe('53.9918'); // M13 0.53992
    expect(r.marginDeliveredPct).toBe('53.9918'); // M14
  });

  it('prices the warranty extension as 9 % of COGS with a 15 % margin', () => {
    const warranty = {
      quantity: '1',
      costMethod: 'percent_of_cogs' as const,
      costPercent: '9',
      unitCost: '0',
      costCurrency: 'AED',
      supplierDiscountPct: '0',
      shippingPct: '0',
      marginPct: '15',
    };
    const r = costOption(
      { priceBasis: 'delivered', discountPct: '0', lines: [...qt571Option1, warranty] },
      ctx,
    );
    // Sheet row 22: 1,259.8565 USD cost, 1,482.1842 USD price → × 3.685
    expect(r.lines[5].unitCostExWorks).toBe((1259.8565472 * 3.685).toFixed(6));
    expect(r.lines[5].lineTotal).toBe((1482.1841731764707 * 3.685).toFixed(2));
  });

  it('applies the supplier discount before shipping and margin', () => {
    const r = costOption(
      {
        priceBasis: 'delivered',
        discountPct: '0',
        lines: [usd('100', '50', { supplierDiscountPct: '10', costCurrency: 'AED' })],
      },
      ctx,
    );
    expect(r.lines[0].unitCostExWorks).toBe('90.000000');
    expect(r.lines[0].unitCostDelivered).toBe('108.000000');
    expect(r.lines[0].unitPriceExWorks).toBe('180.00');
    expect(r.lines[0].unitPrice).toBe('216.00');
    expect(r.marginPct).toBe('50.0000');
  });

  it('can quote ex works', () => {
    const r = costOption(
      {
        priceBasis: 'ex_works',
        discountPct: '0',
        lines: [usd('100', '50', { costCurrency: 'AED' })],
      },
      ctx,
    );
    expect(r.subtotal).toBe('200.00');
    expect(r.cost).toBe('100.00');
  });

  it('uses a manual price override and reports the resulting margin', () => {
    const r = costOption(
      {
        priceBasis: 'delivered',
        discountPct: '0',
        lines: [usd('100', '50', { costCurrency: 'AED', unitPriceOverride: '150' })],
      },
      ctx,
    );
    expect(r.subtotal).toBe('150.00');
    expect(r.lines[0].marginPct).toBe('20.0000'); // (150 − 120) / 150
  });

  it('multiplies by quantity and rounds each line', () => {
    const r = costOption(
      {
        priceBasis: 'delivered',
        discountPct: '0',
        lines: [usd('10.333', '0', { quantity: '3', shippingPct: '0', costCurrency: 'AED' })],
      },
      ctx,
    );
    expect(r.lines[0].lineTotal).toBe('31.00');
  });

  it('refuses a currency without a rate and a margin of 100 %', () => {
    expect(() =>
      costOption(
        {
          priceBasis: 'delivered',
          discountPct: '0',
          lines: [usd('1', '10', { costCurrency: 'EUR' })],
        },
        ctx,
      ),
    ).toThrow(CostingError);
    expect(() =>
      costOption({ priceBasis: 'delivered', discountPct: '0', lines: [usd('1', '100')] }, ctx),
    ).toThrow(CostingError);
  });
});

describe('costing a line with no cost', () => {
  it('needs no exchange rate for it', () => {
    const r = costOption(
      {
        priceBasis: 'ex_works',
        discountPct: '0',
        lines: [usd('0', '0', { unitPriceOverride: '1000' })],
      },
      { currency: 'AED', fxRates: {}, vatRate: '5' },
    );
    expect(r.netTotal).toBe('1000.00');
  });
});
