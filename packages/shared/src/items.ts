/**
 * Item master lists agreed on 3 Dec 2026 (docs/standards.md §4).
 *
 * Units of measure are a fixed list. Older data and spreadsheets use other
 * spellings (EA, m2, SET, Nos …); `normalizeUnit` maps those to the list and
 * returns null for anything else.
 */
export const UNITS = ['pcs', 'm', 'm²', 'set', 'lot', 'hour', 'day'] as const;
export type Unit = (typeof UNITS)[number];

export const UNIT_LABELS: Record<Unit, string> = {
  pcs: 'pcs (each)',
  m: 'm (metre)',
  'm²': 'm² (square metre)',
  set: 'set',
  lot: 'lot',
  hour: 'hour',
  day: 'day',
};

const SYNONYMS: Record<string, Unit> = {};
const add = (unit: Unit, words: string[]) => words.forEach((w) => (SYNONYMS[w] = unit));
add('pcs', [
  'pcs',
  'ea',
  'each',
  'pc',
  'piece',
  'pieces',
  'no',
  'nos',
  'no.',
  'unit',
  'units',
  'nr',
]);
add('m', ['m', 'mtr', 'mtrs', 'meter', 'meters', 'metre', 'metres', 'lm', 'rm']);
add('m²', ['m²', 'm2', 'sqm', 'sq.m', 'sq m', 'sq.m.']);
add('set', ['set', 'sets']);
add('lot', ['lot', 'lots', 'ls', 'lump sum', 'lumpsum']);
add('hour', ['hour', 'hours', 'hr', 'hrs']);
add('day', ['day', 'days']);

export function normalizeUnit(value: string | null | undefined): Unit | null {
  if (value === null || value === undefined) return null;
  return SYNONYMS[value.trim().toLowerCase()] ?? null;
}

/** Revision letters of SHASHAT part numbers: A, B, C … skipping I and O. */
export const PART_REVISIONS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'.split('');

/** Parse a SHASHAT part number: LAWN-0012-A, or BVMS-0001 for software. */
export function parsePartNumber(
  value: string,
): { family: string; seq: number; revision: string | null } | null {
  const m = /^([A-Z]{4})-(\d{4})(?:-([A-HJ-NP-Z]))?$/.exec(value.trim().toUpperCase());
  if (!m || Number(m[2]) < 1) return null;
  return { family: m[1], seq: Number(m[2]), revision: m[3] ?? null };
}
