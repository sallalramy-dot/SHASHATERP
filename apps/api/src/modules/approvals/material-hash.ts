import { createHash } from 'node:crypto';

/**
 * Deterministic JSON: object keys sorted at every level, so the same data
 * always produces the same hash regardless of property order.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new Error('Non-finite number in material fields');
    if (typeof value === 'bigint') return value.toString();
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalize);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = normalize(v);
  }
  return out;
}

/**
 * Hash of the fields whose change must invalidate an approval (prices,
 * quantities, discounts, payment and delivery terms, totals, customer or
 * supplier...). Each document module decides which fields are material.
 * Represent money as strings (e.g. "1250.00") so 1250 and 1250.0 cannot
 * hash differently.
 */
export function materialHash(fields: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(fields)).digest('hex');
}
