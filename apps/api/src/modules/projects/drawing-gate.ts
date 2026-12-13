import { ConflictException } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { DB, SubmittalKind, SubmittalStatus } from '../../database/schema';

/** The customer's answer codes: A approved, B approved as noted (both let work go ahead). */
export const APPROVED_SUBMITTAL: readonly SubmittalStatus[] = ['approved', 'approved_as_noted'];

export const SUBMITTAL_STATUS_LABELS: Record<SubmittalStatus, string> = {
  draft: 'draft, not sent',
  submitted: 'with the customer',
  approved: 'A approved',
  approved_as_noted: 'B approved as noted',
  revise_resubmit: 'C revise and resubmit',
  rejected: 'D rejected',
  withdrawn: 'withdrawn',
};

export const SUBMITTAL_KIND_LABELS: Record<SubmittalKind, string> = {
  shop_drawing: 'Shop drawing',
  technical: 'Technical / material submittal',
  sample: 'Sample',
  method_statement: 'Method statement',
  as_built: 'As-built drawing',
  other: 'Other',
};

export interface DrawingGate {
  /** Stage 3 and production may go ahead. */
  ok: boolean;
  /** The project manager recorded that the project needs no drawing approval. */
  waived: boolean;
  note: string | null;
  /** The shop drawings that count (latest revision of each number). */
  approved: { number: string; revision: number; title: string }[];
  pending: { number: string; revision: number; title: string; status: SubmittalStatus }[];
  /** Why it is not ok yet, in words. */
  reason: string | null;
}

/**
 * Are the project's shop drawings approved by the customer (PRJ-4, MFG-4)?
 *
 * Per submittal number only the latest revision that is not withdrawn
 * counts. With a product, the shop drawings of that product and those that
 * name no product (they cover the whole project) count; without one, all of
 * them. At least one must exist and every one must be approved (A) or
 * approved as noted (B).
 */
export async function drawingGate(
  executor: Kysely<DB>,
  projectId: string,
  productId?: string | null,
): Promise<DrawingGate> {
  const p = await executor
    .selectFrom('projects')
    .select(['code', 'drawings_required', 'drawings_note'])
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow();
  if (!p.drawings_required)
    return {
      ok: true,
      waived: true,
      note: p.drawings_note,
      approved: [],
      pending: [],
      reason: null,
    };
  const rows = await executor
    .selectFrom('project_submittals')
    .select(['number', 'revision', 'title', 'status', 'product_id'])
    .where('project_id', '=', projectId)
    .where('kind', '=', 'shop_drawing')
    .where('status', '!=', 'withdrawn')
    .orderBy('number')
    .orderBy('revision', 'desc')
    .execute();
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.number)) latest.set(r.number, r);
  const covering = [...latest.values()].filter(
    (r) => !productId || r.product_id === null || r.product_id === productId,
  );
  const approved = covering.filter((r) => APPROVED_SUBMITTAL.includes(r.status));
  const pending = covering.filter((r) => !APPROVED_SUBMITTAL.includes(r.status));
  let reason: string | null = null;
  if (!covering.length)
    reason = productId
      ? `Project ${p.code} has no shop drawing for this product on its submittal register`
      : `Project ${p.code} has no shop drawings on its submittal register`;
  else if (pending.length)
    reason = `Waiting for the customer to approve ${pending
      .map(
        (r) => `${r.number} rev ${r.revision} "${r.title}" (${SUBMITTAL_STATUS_LABELS[r.status]})`,
      )
      .join(', ')}`;
  return {
    ok: reason === null,
    waived: false,
    note: null,
    approved: approved.map(({ number, revision, title }) => ({ number, revision, title })),
    pending: pending.map(({ number, revision, title, status }) => ({
      number,
      revision,
      title,
      status,
    })),
    reason,
  };
}

/** Refuse a step that needs the customer's drawing approval (409 drawings_not_approved). */
export async function assertDrawingsApproved(
  executor: Kysely<DB>,
  projectId: string,
  step: string,
  productId?: string | null,
) {
  const gate = await drawingGate(executor, projectId, productId);
  if (gate.ok) return gate;
  throw new ConflictException({
    code: 'drawings_not_approved',
    message: `${gate.reason}. ${step} waits for the customer's approval of the shop drawings (code A or B), unless the project manager records that the project needs none.`,
    pending: gate.pending,
  });
}

/** The live project a production order is built for, if any (by sales order, else project code). */
export async function projectForProduction(
  executor: Kysely<DB>,
  companyId: string,
  order: { sales_order_id: string | null; project_reference: string | null },
): Promise<{ id: string; code: string } | null> {
  const find = (column: 'sales_order_id' | 'code', value: string) =>
    executor
      .selectFrom('projects')
      .select(['id', 'code'])
      .where('company_id', '=', companyId)
      .where('status', '!=', 'cancelled')
      .where(column, '=', value)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
  const bySalesOrder = order.sales_order_id
    ? await find('sales_order_id', order.sales_order_id)
    : null;
  if (bySalesOrder) return bySalesOrder;
  const byCode = order.project_reference ? await find('code', order.project_reference) : null;
  return byCode ?? null;
}
