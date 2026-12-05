/**
 * Document types that can go through the approval engine. Later phases add
 * their own (e.g. 'sales_order', 'purchase_order', 'payment_voucher').
 * The engine itself is generic: any string is accepted at the database level,
 * this list is what the UI offers when configuring policies.
 */
export const APPROVABLE_DOCUMENT_TYPES = [
  'quotation',
  'bom',
  'sales_order',
  'purchase_requisition',
  'purchase_order',
  'stock_adjustment',
  'payment_voucher',
  'journal_entry',
  'project_budget',
  'credit_note',
  'leave_request',
  'expense_claim',
  'overtime_request',
  'payroll_run',
  'rma',
  'controlled_document',
] as const;

export const DOCUMENT_TYPE_LABELS: Record<(typeof APPROVABLE_DOCUMENT_TYPES)[number], string> = {
  quotation: 'Quotation',
  bom: 'Bill of material',
  sales_order: 'Sales order',
  purchase_requisition: 'Purchase requisition',
  purchase_order: 'Purchase order',
  stock_adjustment: 'Stock adjustment / write-off',
  payment_voucher: 'Supplier payment',
  journal_entry: 'Journal entry',
  project_budget: 'Project budget',
  credit_note: 'Credit note',
  leave_request: 'Leave request',
  expense_claim: 'Expense claim',
  overtime_request: 'Overtime request',
  payroll_run: 'Payroll run',
  rma: 'RMA (replacement or credit)',
  controlled_document: 'Controlled document (quality)',
};

export type ApprovalRequestStatus =
  'pending' | 'approved' | 'rejected' | 'returned' | 'cancelled' | 'superseded';

export type ApprovalStepStatus =
  'waiting' | 'pending' | 'approved' | 'rejected' | 'returned' | 'skipped';

export type ApproverKind = 'role' | 'user' | 'line_manager';

export type ApprovalAction = 'approve' | 'reject' | 'return';
