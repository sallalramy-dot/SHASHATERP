import { sql, type Kysely } from 'kysely';
import type { DB } from '../../database/schema';

/** Internal documents: PREFIX-YY-NNNN, restart every January (docs/standards.md, section 2). */
export const QUALITY_SEQUENCES = [
  { type: 'ncr', prefix: 'NCR', padding: 4, yearDigits: 2 as const },
  { type: 'capa', prefix: 'CAPA', padding: 4, yearDigits: 2 as const },
  { type: 'supplier_evaluation', prefix: 'SE', padding: 4, yearDigits: 2 as const },
  { type: 'quality_audit', prefix: 'AUD', padding: 4, yearDigits: 2 as const },
  // Master list: never restarts.
  { type: 'certificate', prefix: 'CERT', padding: 4, resetYearly: false },
];

/** Add whole months to a YYYY-MM-DD date (end of month is kept: 31 Jan + 1 → 28/29 Feb). */
export function addMonths(d: string, n: number): string {
  const [y, m, day] = d.slice(0, 10).split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString().slice(0, 10);
}

/** Days from a to b (negative when b is before a). */
export function daysBetween(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) /
      86_400_000,
  );
}

/** Next revision letter: A → B … Z → AA. */
export function nextRevision(current: string | null | undefined): string {
  if (!current) return 'A';
  if (/^\d+$/.test(current)) return String(Number(current) + 1).padStart(current.length, '0');
  const chars = current.toUpperCase().split('');
  let i = chars.length - 1;
  while (i >= 0) {
    if (chars[i] !== 'Z') {
      chars[i] = String.fromCharCode(chars[i].charCodeAt(0) + 1);
      return chars.join('');
    }
    chars[i] = 'A';
    i--;
  }
  return `A${chars.join('')}`;
}

/** Settings row and numbering for a company, created on first use. Idempotent. */
export async function ensureQuality(executor: Kysely<DB>, companyId: string) {
  const row = await executor
    .selectFrom('quality_settings')
    .selectAll()
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (row) return row;
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`quality-setup:${companyId}`}))`.execute(
    executor,
  );
  for (const sq of QUALITY_SEQUENCES)
    await executor
      .insertInto('document_sequences')
      .values({
        company_id: companyId,
        document_type: sq.type,
        prefix: sq.prefix,
        padding: sq.padding,
        reset_yearly: sq.resetYearly ?? true,
        show_year: sq.resetYearly ?? true,
        year_digits: 'yearDigits' in sq ? sq.yearDigits : 4,
      })
      .onConflict((oc) => oc.columns(['company_id', 'document_type']).doNothing())
      .execute();
  await executor
    .insertInto('quality_settings')
    .values({ company_id: companyId })
    .onConflict((oc) => oc.column('company_id').doNothing())
    .execute();
  return executor
    .selectFrom('quality_settings')
    .selectAll()
    .where('company_id', '=', companyId)
    .executeTakeFirstOrThrow();
}
