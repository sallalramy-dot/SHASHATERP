/**
 * Map a camelCase API body onto snake_case columns, keeping only the keys
 * that were sent (so PATCH leaves the rest alone).
 */
export function toColumns<B extends object>(
  body: B,
  map: { [K in keyof B]?: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(map) as [keyof B, string][]) {
    const v = body[key];
    if (v !== undefined) out[column] = v;
  }
  return out;
}

/** Escape a user search term for ILIKE. */
export function likePattern(search: string): string {
  return `%${search.replace(/[%_\\]/g, '\\$&')}%`;
}

/**
 * For inserts/updates built from a validated, already-mapped API body:
 * the zod schema and the column map guarantee the shape, which Kysely's
 * static types cannot follow through a Record.
 */
export function loose(values: Record<string, unknown>): never {
  return values as never;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID.test(v);
