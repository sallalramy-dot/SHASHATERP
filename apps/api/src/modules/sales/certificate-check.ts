import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { DB } from '../../database/schema';

/**
 * A product certificate problem on a quote line (QUO-3; process map: "a
 * product whose certificate has expired cannot be quoted without a
 * warning"). Certificates are matched to a line's product directly or
 * through its family (a certificate for "LAWN" or "LawnLED" covers every
 * LawnLED product). Per standard, a product is covered when one certificate
 * of that standard is active and in date; superseded ones are ignored.
 */
export interface CertificateWarning {
  product_id: string;
  item_code: string;
  sku: string;
  standard: string;
  certificate_id: string;
  certificate_code: string;
  status: string;
  expires_on: string | null;
  /** expired / suspended: needs acknowledging on submit; expires_before_validity: a reminder. */
  kind: 'expired' | 'suspended' | 'expires_before_validity';
  blocking: boolean;
  message: string;
}

export async function certificateWarnings(
  executor: Kysely<DB>,
  companyId: string,
  quotationId: string,
  validUntil: string,
): Promise<CertificateWarning[]> {
  const company = await executor
    .selectFrom('companies')
    .select('timezone')
    .where('id', '=', companyId)
    .executeTakeFirstOrThrow();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: company.timezone }).format(new Date());
  const rows = await sql<{
    product_id: string;
    item_code: string;
    sku: string;
    certificate_id: string;
    code: string;
    standard: string;
    status: string;
    expires_on: string | null;
  }>`
    SELECT DISTINCT p.id AS product_id, p.item_code, p.sku, c.id AS certificate_id, c.code,
           c.standard, c.status, to_char(c.expires_on, 'YYYY-MM-DD') AS expires_on
      FROM quotation_lines l
      JOIN quotation_sections s ON s.id = l.section_id
      JOIN quotation_options o ON o.id = s.option_id
      JOIN products p ON p.id = l.product_id
      LEFT JOIN product_families f ON f.company_id = p.company_id AND f.code = p.family
      JOIN certificates c ON c.company_id = p.company_id AND c.kind = 'product'
       AND c.status <> 'superseded'
       AND (c.product_id = p.id
            OR (c.product_id IS NULL AND c.product_family IS NOT NULL AND p.family IS NOT NULL
                AND (upper(btrim(c.product_family)) = p.family
                     OR lower(btrim(c.product_family)) = lower(btrim(split_part(f.name, ':', 1))))))
     WHERE o.quotation_id = ${quotationId} AND p.company_id = ${companyId}
     ORDER BY p.item_code, c.standard, c.code`.execute(executor);

  const groups = new Map<string, typeof rows.rows>();
  for (const r of rows.rows) {
    const key = `${r.product_id}|${r.standard.trim().toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: CertificateWarning[] = [];
  const latest = (list: typeof rows.rows) =>
    [...list].sort((a, b) => (b.expires_on ?? '9999').localeCompare(a.expires_on ?? '9999'))[0];
  for (const list of groups.values()) {
    const valid = list.filter(
      (c) => c.status === 'active' && (c.expires_on === null || c.expires_on >= today),
    );
    const base = (c: (typeof list)[number]) => ({
      product_id: c.product_id,
      item_code: c.item_code,
      sku: c.sku,
      standard: c.standard,
      certificate_id: c.certificate_id,
      certificate_code: c.code,
      status: c.status,
      expires_on: c.expires_on,
    });
    if (!valid.length) {
      const c = latest(list);
      const suspended = c.status === 'suspended' || c.status === 'withdrawn';
      out.push({
        ...base(c),
        kind: suspended ? 'suspended' : 'expired',
        blocking: true,
        message: suspended
          ? `${c.sku}: ${c.standard} certificate ${c.code} is ${c.status}`
          : `${c.sku}: ${c.standard} certificate ${c.code} expired on ${c.expires_on}`,
      });
      continue;
    }
    const c = latest(valid);
    if (c.expires_on !== null && c.expires_on < validUntil)
      out.push({
        ...base(c),
        kind: 'expires_before_validity',
        blocking: false,
        message: `${c.sku}: ${c.standard} certificate ${c.code} expires on ${c.expires_on}, before this quote's validity ends (${validUntil})`,
      });
  }
  return out;
}
