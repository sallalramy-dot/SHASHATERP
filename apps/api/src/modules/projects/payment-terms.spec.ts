import { milestonesFromTerms } from './payment-terms';

const plan = (t: string) =>
  milestonesFromTerms(t)?.map((m) => [m.billingPct, m.stage, m.name]) ?? null;

describe('milestones from payment terms', () => {
  it("reads SHASHAT's usual 50/50 terms", () => {
    expect(plan('50% in advance (upon P.O.); 50% prior to pickup')).toEqual([
      ['50', 1, 'In advance (upon P.O.)'],
      ['50', 5, 'Prior to pickup'],
    ]);
  });

  it('reads a supply-and-install split', () => {
    expect(
      plan(
        '30% advance with PO, 60% on delivery, 5% after testing & commissioning, 5% on handover',
      ),
    ).toEqual([
      ['30', 1, 'Advance with PO'],
      ['60', 5, 'On delivery'],
      ['5', 6, 'After testing & commissioning'],
      ['5', 7, 'On handover'],
    ]);
  });

  it('reads 100% advance', () => {
    expect(plan('100% in advance')).toEqual([['100', 1, 'In advance']]);
  });

  it('gives up when the parts do not add up to 100 or have no percentages', () => {
    expect(plan('50% advance')).toBeNull();
    expect(plan('Net 30 days from invoice')).toBeNull();
    expect(plan('')).toBeNull();
  });
});
