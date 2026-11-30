import { evaluateSheet, formatValue, isError, literal, shiftFormula } from '@shashat/shared';

const calc = (cells: Record<string, string>) => {
  const v = evaluateSheet(cells);
  return (k: string) => (isError(v[k]) ? String(v[k]) : v[k]);
};

describe('workbook formulas', () => {
  it('reads typed numbers, percentages and text', () => {
    expect(literal('1,200.50')).toBe(1200.5);
    expect(literal('20%')).toBe(0.2);
    expect(literal('-3')).toBe(-3);
    expect(literal('LED wall')).toBe('LED wall');
    expect(literal('1,2')).toBe('1,2');
  });

  it('calculates arithmetic with precedence, references and ranges', () => {
    const v = calc({
      A1: '10',
      A2: '20',
      A3: '30',
      B1: '=A1+A2*2',
      B2: '=(A1+A2)*2',
      B3: '=-A1^2', // as in Excel, the minus applies first
      B4: '=SUM(A1:A3)',
      B5: '=AVERAGE(A1:A3)',
      B6: '=A1*50%',
      B7: '=$A$1/4',
      B8: '=MAX(A1:A3)-MIN(A1:A3)',
      B9: '=ROUND(2/3, 2)',
    });
    expect(v('B1')).toBe(50);
    expect(v('B2')).toBe(60);
    expect(v('B3')).toBe(100);
    expect(v('B4')).toBe(60);
    expect(v('B5')).toBe(20);
    expect(v('B6')).toBe(5);
    expect(v('B7')).toBe(2.5);
    expect(v('B8')).toBe(20);
    expect(v('B9')).toBe(0.67);
  });

  it('prices a line the SHASHAT way: cost / (1 - margin)', () => {
    const v = calc({
      A1: '1000', // unit cost USD
      B1: '3.6725', // FX
      C1: '10%', // supplier discount
      D1: '20%', // shipping & duty
      E1: '52%', // margin
      F1: '=A1*B1*(1-C1)*(1+D1)',
      G1: '=ROUND(F1/(1-E1),2)',
    });
    expect(v('F1')).toBeCloseTo(3966.3, 6);
    expect(v('G1')).toBe(8263.13);
  });

  it('handles text, logic and errors', () => {
    const v = calc({
      A1: 'LED',
      A2: '=A1&" wall"',
      A3: '=IF(B1>5,"big","small")',
      B1: '7',
      B2: '=1/0',
      B3: '=IFERROR(B2,0)',
      B4: '=A1*2',
      B5: '=NOPE(1)',
      B6: '=C1',
      C1: '=B6',
      B7: '=SUM(B1,',
      B8: '=COUNT(A1:B1)',
      B9: '=AND(B1>1, OR(FALSE, B1=7))',
    });
    expect(v('A2')).toBe('LED wall');
    expect(v('A3')).toBe('big');
    expect(v('B2')).toBe('#DIV/0!');
    expect(v('B3')).toBe(0);
    expect(v('B4')).toBe('#VALUE!');
    expect(v('B5')).toBe('#NAME?');
    expect(v('B6')).toBe('#CYCLE!');
    expect(v('C1')).toBe('#CYCLE!');
    expect(v('B7')).toBe('#ERROR!');
    expect(v('B8')).toBe(1);
    expect(v('B9')).toBe(true);
  });

  it('looks up a rate in a table', () => {
    const v = calc({
      A1: 'USD',
      B1: '3.6725',
      A2: 'EUR',
      B2: '4.02',
      C1: '=VLOOKUP("eur", A1:B2, 2)',
      C2: '=VLOOKUP("GBP", A1:B2, 2)',
      C3: '=IFERROR(VLOOKUP("GBP", A1:B2, 2), 1)',
      C4: '=VLOOKUP("USD", A1:B2, 3)',
    });
    expect(v('C1')).toBe(4.02);
    expect(v('C2')).toBe('#N/A');
    expect(v('C3')).toBe(1);
    expect(v('C4')).toBe('#REF!');
  });

  it('shifts relative references when a formula is filled or copied', () => {
    expect(shiftFormula('=A1*$B$1+B$2+$C3', 1, 2)).toBe('=B3*$B$1+C$2+$C5');
    expect(shiftFormula('=SUM(A1:A3)&"A1"', 0, 1)).toBe('=SUM(A2:A4)&"A1"');
    expect(shiftFormula('=A1', 0, -1)).toBe('=#REF!');
    expect(shiftFormula('plain A1', 0, 1)).toBe('plain A1');
  });

  it('formats values for display', () => {
    expect(formatValue(1234567.891)).toBe('1,234,567.891');
    expect(formatValue(true)).toBe('TRUE');
  });
});
