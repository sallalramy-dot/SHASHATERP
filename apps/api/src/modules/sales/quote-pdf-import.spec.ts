import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Decimal from 'decimal.js';
import { parseQuotePdf, pdfToSections } from './quote-pdf-import';

const fixture = (name: string) =>
  readFileSync(join(__dirname, '../../../test/fixtures', name), 'utf8');

describe('quote PDF item tables', () => {
  it('reads models, descriptions, quantities and grouped prices (pdftotext -table)', () => {
    const pdf = parseQuotePdf(fixture('quote-sabha.table.txt'))!;
    expect(pdf.currency).toBe('AED');
    expect(pdf.sections.map((s) => s.title)).toEqual([
      'Al Ain Outdoor Video Wall',
      'Mounting Steel Structure Works & Electrical Works',
    ]);
    const items = pdf.sections.flatMap((s) => s.items);
    expect(items.map((i) => i.model)).toEqual([
      'LawnLED-P7.8-OUT-A-M',
      'Cabling 7.8 PP',
      'Screen LED Controller',
      'Spare Parts',
      'Steel Structure Works',
      'Structure Installation',
      'Cladding',
      'Electrical Works',
    ]);
    expect(items.map((i) => i.quantity.toNumber())).toEqual([30, 1, 1, 1, 1, 1, 1, 1]);
    expect(items[0]!.price!.toFixed(2)).toBe('195598.81');
    expect(items[5]!.price!.toFixed(2)).toBe('75000.00');
    expect(pdf.itemsTotal.toFixed(2)).toBe('270598.81');
    // The configuration above the first item is part of its description.
    expect(items[0]!.description[0]).toBe(
      'Screen (6x5 of 7.8 mm LawnLED Video Wall Configuration)',
    );
    expect(items[0]!.description).toContain('Module Size: 500 x 250 mm.');
    expect(items[3]!.description.join(' ')).toMatch(/3 years full warranty period\.$/);

    const sections = pdfToSections(pdf, true, new Decimal('270598.81'));
    expect(sections.map((s) => s.priceDisplay)).toEqual(['lump_sum', 'lump_sum']);
    expect(sections[0]!.lines[0]).toMatchObject({ quantity: '30', unitPriceOverride: '6519.96' });
    const unpriced = pdfToSections(pdf, false, new Decimal('27059.88'));
    expect(unpriced[1]!.lines.at(-1)).toMatchObject({
      description: 'Price as quoted',
      unitPriceOverride: '27059.88',
    });
  });

  it('reads a run-together row and a USD quote (pdftotext -layout)', () => {
    const pdf = parseQuotePdf(fixture('quote-usd.layout.txt'))!;
    expect(pdf.currency).toBe('USD');
    const items = pdf.sections.flatMap((s) => s.items);
    expect(items.map((i) => [i.model, i.quantity.toNumber(), i.price?.toNumber()])).toEqual([
      ['Taif-LSR-FHD-70', 105, 1085858],
      ['Taif-VWB-70', 35, 31080],
    ]);
    expect(pdf.itemsTotal.toNumber()).toBe(1116938);
  });

  it('gives nothing for a page with no item table', () => {
    expect(parseQuotePdf('Site acceptance test\nSigned by')).toBeNull();
  });
});
