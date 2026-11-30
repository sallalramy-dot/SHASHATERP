import { Kysely } from 'kysely';
import type { RequestContext } from './auth-context';
import type { DB } from '../database/schema';

/** The exact reason a value is not a valid UAE TRN, or null when it is valid. */
export function trnIssue(raw: string): string | null {
  const v = raw.trim();
  const digits = v.replace(/\D/g, '');
  const other = v.replace(/[\d\s-]/g, '');
  if (other)
    return `"${v}" contains characters other than digits (${[...new Set(other)].join(' ')}); a UAE TRN is 15 digits`;
  if (digits.length !== 15)
    return `${digits} has ${digits.length} digit${digits.length === 1 ? '' : 's'}; a UAE TRN has 15 (${digits.length < 15 ? `${15 - digits.length} missing` : `${digits.length - 15} too many`})`;
  return null;
}

/**
 * Split a TRN entered or read from a document: a valid one (spaces and dashes
 * removed) goes in vat_trn; any other is kept as printed with the reason, and
 * vat_trn is left empty. Only acts when the values carry vat_trn.
 */
export function placeTrn<T extends Record<string, unknown>>(values: T): T & { trnIssue?: string } {
  if (!('vat_trn' in values)) return values;
  const raw = values.vat_trn as string | null | undefined;
  if (raw == null || raw.trim() === '')
    return { ...values, vat_trn: null, vat_trn_as_printed: null, vat_trn_issue: null };
  const issue = trnIssue(raw);
  if (!issue)
    return {
      ...values,
      vat_trn: raw.replace(/\D/g, ''),
      vat_trn_as_printed: null,
      vat_trn_issue: null,
    };
  return {
    ...values,
    vat_trn: null,
    vat_trn_as_printed: raw.trim(),
    vat_trn_issue: issue,
    trnIssue: issue,
  };
}

/** Leave a comment on the record so the TRN is reviewed later. */
export async function commentTrnForReview(
  db: Kysely<DB>,
  ctx: RequestContext,
  entityType: 'customer' | 'supplier',
  entityId: string,
  printed: string,
  issue: string,
) {
  await db
    .insertInto('record_comments')
    .values({
      company_id: ctx.companyId!,
      entity_type: entityType,
      entity_id: entityId,
      author_id: ctx.user!.id,
      body: `TRN to review: ${printed} is on file as printed but is not a valid UAE TRN. ${issue[0]!.toUpperCase()}${issue.slice(1)}. Confirm the TRN with the ${entityType} and correct it.`,
    })
    .execute();
}
