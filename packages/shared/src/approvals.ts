/**
 * Document types that can go through the approval engine. Later phases add
 * their own (e.g. 'sales_order', 'purchase_order', 'payment_voucher').
 * The engine itself is generic: any string is accepted at the database level,
 * this list is what the UI offers when configuring policies.
 */
export const APPROVABLE_DOCUMENT_TYPES = [
  'quotation',
  'sales_order',
  'purchase_requisition',
  'purchase_order',
  'payment_voucher',
  'journal_entry',
  'leave_request',
  'expense_claim',
] as const;

export type ApprovalRequestStatus =
  'pending' | 'approved' | 'rejected' | 'returned' | 'cancelled' | 'superseded';

export type ApprovalStepStatus =
  'waiting' | 'pending' | 'approved' | 'rejected' | 'returned' | 'skipped';

export type ApproverKind = 'role' | 'user' | 'line_manager';

export type ApprovalAction = 'approve' | 'reject' | 'return';
