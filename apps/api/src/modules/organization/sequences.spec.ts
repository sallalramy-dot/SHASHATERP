import { formatNumber, yearIn } from './sequences.service';

describe('document numbering', () => {
  it('formats with year and padding', () => {
    expect(formatNumber('QT', 42, 6, 2026)).toBe('QT-2026-000042');
    expect(formatNumber('PO', 7, 4, null)).toBe('PO-0007');
  });

  it("formats SHASHAT's quote numbers with a 2-digit year", () => {
    expect(formatNumber('SHA-QT', 571, 3, 2025, 2)).toBe('SHA-QT-25-571');
  });

  it('takes the year in the company time zone', () => {
    // 31 Dec 2026 21:00 UTC is already 1 Jan 2027 in Dubai (UTC+4).
    const at = new Date('2026-12-31T21:00:00Z');
    expect(yearIn('Asia/Dubai', at)).toBe(2027);
    expect(yearIn('UTC', at)).toBe(2026);
  });
});
