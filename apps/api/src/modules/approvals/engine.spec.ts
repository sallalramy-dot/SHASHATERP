import { canonicalJson, materialHash } from './material-hash';
import { applicableSteps, toCents, type PolicyStepConfig } from './policy-resolution';

const step = (sequence: number, min: string | null): PolicyStepConfig => ({
  sequence,
  name: `s${sequence}`,
  approver_kind: 'role',
  approver_role_id: 'r',
  approver_user_id: null,
  min_amount: min,
});

describe('material hash', () => {
  it('ignores key order at every level', () => {
    const a = {
      total: '100.00',
      lines: [{ qty: 2, price: '50.00' }],
      terms: { days: 30, mode: 'credit' },
    };
    const b = {
      terms: { mode: 'credit', days: 30 },
      lines: [{ price: '50.00', qty: 2 }],
      total: '100.00',
    };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(materialHash(a)).toBe(materialHash(b));
  });

  it('changes when a material value changes', () => {
    expect(materialHash({ total: '100.00' })).not.toBe(materialHash({ total: '100.01' }));
  });

  it('keeps array order significant', () => {
    expect(materialHash({ l: [1, 2] })).not.toBe(materialHash({ l: [2, 1] }));
  });

  it('drops undefined values and rejects NaN', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(() => materialHash({ a: Number.NaN })).toThrow();
  });
});

describe('policy step resolution', () => {
  const steps = [step(30, '500000.00'), step(10, null), step(20, '100000')];

  it('applies only the unconditional step below the first threshold', () => {
    expect(applicableSteps(steps, '99999.99').map((s) => s.sequence)).toEqual([10]);
  });

  it('includes a threshold step at exactly the threshold', () => {
    expect(applicableSteps(steps, '100000.00').map((s) => s.sequence)).toEqual([10, 20]);
  });

  it('applies the full chain for large amounts, in sequence order', () => {
    expect(applicableSteps(steps, '750000').map((s) => s.sequence)).toEqual([10, 20, 30]);
  });

  it('applies every step when the document has no amount', () => {
    expect(applicableSteps(steps, null)).toHaveLength(3);
  });

  it('parses amounts without floating point error', () => {
    expect(toCents('0.1')).toBe(10n);
    expect(toCents('100000.05')).toBe(10000005n);
    expect(() => toCents('1e5')).toThrow();
  });
});

describe('applicableSteps with margin floors (quotations)', () => {
  const s = (sequence: number, min: string | null, below: string | null): PolicyStepConfig => ({
    sequence,
    name: `s${sequence}`,
    approver_kind: 'role',
    approver_role_id: 'r',
    approver_user_id: null,
    min_amount: min,
    below_margin_pct: below,
  });
  // Agreed placeholders: line manager always; Ops from 250k or under 50 %; CEO from 1M or under 40 %.
  const doa = [s(10, null, null), s(20, '250000', '50'), s(30, '1000000', '40')];
  const seq = (amount: string, margin: string | null) =>
    applicableSteps(doa, amount, margin).map((x) => x.sequence);

  it('needs only the line manager for a small, healthy-margin quote', () => {
    expect(seq('60000', '52')).toEqual([10]);
  });
  it('adds the Operations Director when the margin is under 50 %', () => {
    expect(seq('60000', '47.2')).toEqual([10, 20]);
  });
  it('adds the CEO when the margin is under 40 %, whatever the amount', () => {
    expect(seq('20000', '35')).toEqual([10, 20, 30]);
  });
  it('still escalates on amount alone', () => {
    expect(seq('1200000', '55')).toEqual([10, 20, 30]);
  });
  it('ignores margin floors for documents without a margin', () => {
    expect(seq('60000', null)).toEqual([10]);
  });
});
