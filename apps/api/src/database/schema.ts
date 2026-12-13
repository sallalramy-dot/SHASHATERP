import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

/**
 * Kysely table types. Keep in sync with migrations/*.sql.
 * `Generated<T>` marks columns with a database default.
 */
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type TimestampNullable = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
type Json<T = unknown> = ColumnType<T, T | string | undefined, T | string>;
type JsonNullable<T = unknown> = ColumnType<
  T | null,
  T | string | null | undefined,
  T | string | null
>;
type NumericNullable = ColumnType<
  string | null,
  string | number | null | undefined,
  string | number | null
>;

export interface CompaniesTable {
  id: Generated<string>;
  code: string;
  legal_name: string;
  legal_name_ar: string | null;
  trade_license_no: string | null;
  vat_trn: string | null;
  corporate_tax_trn: string | null;
  base_currency: Generated<string>;
  country: Generated<string>;
  timezone: Generated<string>;
  fiscal_year_start_month: Generated<number>;
  default_vat_rate: ColumnType<string, string | number | undefined, string | number>;
  address: Json<Record<string, unknown>>;
  is_active: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface SitesTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  kind: Generated<string>;
  address: Json<Record<string, unknown>>;
  is_active: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface DepartmentsTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  parent_id: string | null;
  is_active: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface DocumentSequencesTable {
  id: Generated<string>;
  company_id: string;
  document_type: string;
  prefix: string;
  padding: Generated<number>;
  reset_yearly: Generated<boolean>;
  show_year: Generated<boolean>;
  current_year: number | null;
  year_digits: Generated<number>;
  next_value: ColumnType<string, string | number | undefined, string | number>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface UsersTable {
  id: Generated<string>;
  email: string;
  display_name: string;
  external_id: string | null;
  employee_no: string | null;
  job_title: string | null;
  manager_id: string | null;
  department_id: string | null;
  status: Generated<'active' | 'inactive'>;
  last_login_at: TimestampNullable;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PermissionsTable {
  code: string;
  description: string;
}

export interface RolesTable {
  id: Generated<string>;
  code: string;
  name: string;
  description: string | null;
  is_system: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface RolePermissionsTable {
  role_id: string;
  permission_code: string;
}

export interface UserRolesTable {
  id: Generated<string>;
  user_id: string;
  role_id: string;
  company_id: string | null;
  created_at: Timestamp;
}

export interface AuditLogTable {
  id: Generated<string>;
  occurred_at: Timestamp;
  actor_id: string | null;
  company_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  before: JsonNullable;
  after: JsonNullable;
  metadata: Json<Record<string, unknown>>;
  request_id: string | null;
  ip_address: string | null;
  /** Who acted: a person, a service account, the system or an assistant. */
  actor_type: ColumnType<
    'user' | 'service' | 'system' | 'assistant' | null,
    'user' | 'service' | 'system' | 'assistant' | null | undefined,
    never
  >;
}

export interface ApprovalPoliciesTable {
  id: Generated<string>;
  company_id: string;
  document_type: string;
  name: string;
  version: Generated<number>;
  is_active: Generated<boolean>;
  distinct_approvers: Generated<boolean>;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ApprovalPolicyStepsTable {
  id: Generated<string>;
  policy_id: string;
  sequence: number;
  name: string;
  approver_kind: 'role' | 'user' | 'line_manager';
  approver_role_id: string | null;
  approver_user_id: string | null;
  min_amount: NumericNullable;
  due_hours: number | null;
  below_margin_pct: NumericNullable;
}

export interface ApprovalRequestsTable {
  id: Generated<string>;
  company_id: string;
  policy_id: string;
  document_type: string;
  document_id: string;
  document_number: string | null;
  document_revision: number;
  material_hash: string;
  material_snapshot: Json<Record<string, unknown>>;
  amount: NumericNullable;
  currency: string | null;
  margin_pct: NumericNullable;
  title: string;
  status: Generated<'pending' | 'approved' | 'rejected' | 'returned' | 'cancelled' | 'superseded'>;
  initiator_id: string;
  submitted_at: Timestamp;
  conflicted_user_ids: ColumnType<string[], string[] | undefined, string[]>;
  conflict_note: string | null;
  completed_at: TimestampNullable;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ApprovalRequestStepsTable {
  id: Generated<string>;
  request_id: string;
  sequence: number;
  name: string;
  approver_kind: 'role' | 'user' | 'line_manager';
  approver_role_id: string | null;
  approver_user_id: string | null;
  status: Generated<'waiting' | 'pending' | 'approved' | 'rejected' | 'returned' | 'skipped'>;
  acted_by: string | null;
  acted_on_behalf_of: string | null;
  acted_at: TimestampNullable;
  due_hours: number | null;
  due_at: TimestampNullable;
  reminded_at: TimestampNullable;
  escalated_at: TimestampNullable;
  activated_at: TimestampNullable;
  comment: string | null;
}

export interface ApprovalDelegationsTable {
  id: Generated<string>;
  company_id: string;
  from_user_id: string;
  to_user_id: string;
  starts_at: ColumnType<Date, Date | string, Date | string>;
  ends_at: ColumnType<Date, Date | string, Date | string>;
  reason: string | null;
  revoked_at: TimestampNullable;
  created_at: Timestamp;
}

export interface NotificationsTable {
  id: Generated<string>;
  user_id: string;
  company_id: string | null;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  data: Json<Record<string, unknown>>;
  read_at: TimestampNullable;
  created_at: Timestamp;
}

export interface NotificationDeliveriesTable {
  id: Generated<string>;
  notification_id: string;
  channel: 'email' | 'teams';
  recipient: string;
  status: Generated<'pending' | 'sent' | 'failed'>;
  attempts: Generated<number>;
  last_error: string | null;
  next_attempt_at: Timestamp;
  sent_at: TimestampNullable;
  created_at: Timestamp;
}

export interface DocumentsTable {
  id: Generated<string>;
  company_id: string;
  entity_type: string;
  entity_id: string;
  document_key: Generated<string>;
  version: Generated<number>;
  category: string | null;
  file_name: string;
  content_type: string;
  size_bytes: ColumnType<string, number | string, number | string>;
  sha256: string;
  storage_key: string;
  uploaded_by: string;
  archived_at: TimestampNullable;
  archived_by: string | null;
  created_at: Timestamp;
}

type Numeric = ColumnType<string, string | number, string | number>;
type NumericDefault = ColumnType<string, string | number | undefined, string | number>;
type DateCol = ColumnType<string, string | undefined, string>;
type DateNullable = ColumnType<string | null, string | null | undefined, string | null>;

export interface CustomersTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  name_ar: string | null;
  kind: Generated<'company' | 'government' | 'individual'>;
  status: Generated<'prospect' | 'active' | 'on_hold' | 'inactive'>;
  industry: string | null;
  vat_trn: string | null;
  vat_trn_as_printed: string | null;
  vat_trn_issue: string | null;
  trade_license_no: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  billing_address: Json<Record<string, unknown>>;
  shipping_address: Json<Record<string, unknown>>;
  payment_terms: string | null;
  credit_overdue_days: number | null;
  credit_limit: NumericNullable;
  currency: Generated<string>;
  account_manager_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ContactsTable {
  id: Generated<string>;
  company_id: string;
  customer_id: string;
  name: string;
  job_title: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  is_primary: Generated<boolean>;
  is_active: Generated<boolean>;
  notes: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type OpportunityStage = 'lead' | 'qualified' | 'proposal' | 'negotiation' | 'won' | 'lost';

export interface OpportunitiesTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  customer_id: string;
  contact_id: string | null;
  title: string;
  project_reference: string | null;
  stage: Generated<OpportunityStage>;
  probability: Generated<number>;
  estimated_value: NumericNullable;
  currency: Generated<string>;
  expected_close_date: DateNullable;
  source: string | null;
  owner_id: string | null;
  lost_reason: string | null;
  notes: string | null;
  closed_at: TimestampNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CrmActivitiesTable {
  id: Generated<string>;
  company_id: string;
  customer_id: string;
  opportunity_id: string | null;
  tender_id: string | null;
  kind: 'note' | 'call' | 'meeting' | 'email' | 'task';
  subject: string;
  body: string | null;
  due_at: TimestampNullable;
  done_at: TimestampNullable;
  owner_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

export type ProductKind = 'finished_good' | 'assembly' | 'component' | 'raw_material' | 'service';

export interface ProductsTable {
  id: Generated<string>;
  company_id: string;
  sku: string;
  name: string;
  description: string | null;
  kind: Generated<ProductKind>;
  category: string | null;
  uom: Generated<string>;
  is_purchased: Generated<boolean>;
  is_manufactured: Generated<boolean>;
  /** Supplier price per unit in cost_currency, before supplier_discount_pct (bought-in). */
  purchase_price: NumericNullable;
  cost_currency: Generated<string>;
  supplier_discount_pct: NumericDefault;
  lead_time_days: number | null;
  status: Generated<'active' | 'inactive'>;
  tracking: Generated<'none' | 'lot' | 'serial'>;
  requires_inspection: Generated<boolean>;
  barcode: string | null;
  /** SHA-ITM-00001: assigned by a trigger on insert, never changes. */
  item_code: Generated<string>;
  brand: string | null;
  mpn: string | null;
  family: string | null;
  part_seq: number | null;
  part_revision: string | null;
  /** Generated: FAMILY-NNNN-REV (no revision for software families). */
  part_number: ColumnType<string | null, never, never>;
  software_version: string | null;
  uom_legacy: string | null;
  /** Standard cost per unit in the company currency, set by Manufacturing. */
  standard_cost: NumericNullable;
  standard_cost_note: string | null;
  standard_cost_set_by: string | null;
  standard_cost_set_at: TimestampNullable;
  duplicate_of: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ProductFamiliesTable {
  company_id: string;
  code: string;
  name: string;
  is_software: Generated<boolean>;
  is_active: Generated<boolean>;
  next_seq: Generated<number>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ProductCategoriesTable {
  company_id: string;
  name: string;
  is_active: Generated<boolean>;
  created_at: Timestamp;
}

export type BomStatus = 'draft' | 'in_review' | 'approved' | 'released' | 'obsolete';

export interface BomsTable {
  id: Generated<string>;
  company_id: string;
  product_id: string;
  revision: number;
  status: Generated<BomStatus>;
  base_quantity: NumericDefault;
  notes: string | null;
  change_summary: string | null;
  approval_round: Generated<number>;
  released_at: TimestampNullable;
  released_by: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface BomLinesTable {
  id: Generated<string>;
  bom_id: string;
  line_no: number;
  component_product_id: string;
  quantity: Numeric;
  scrap_pct: NumericDefault;
  reference: string | null;
  notes: string | null;
}

export interface SalesSettingsTable {
  company_id: string;
  fx_rates: Json<Record<string, string>>;
  default_cost_currency: Generated<string>;
  default_shipping_pct: NumericDefault;
  default_margin_pct: NumericDefault;
  min_margin_pct: NumericDefault;
  warranty_cost_pct_per_year: NumericDefault;
  warranty_margin_pct: NumericDefault;
  validity_days: Generated<number>;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_terms: string | null;
  warranty_terms: string | null;
  notes: string | null;
  contact_email: string | null;
  /** "Title: text" lines printed as "Why SHASHAT" on quotations. */
  proposal_why_us: string | null;
  /** "Project | Location | Detail" lines printed as references on quotations. */
  proposal_references: string | null;
  updated_by: string | null;
  updated_at: Timestamp;
  po_tolerance_pct: Generated<string>;
  default_credit_limit: NumericNullable;
}

export type QuotationStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'sent'
  | 'accepted'
  | 'declined'
  | 'superseded'
  | 'cancelled';

export interface QuotationsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  revision: Generated<number>;
  status: Generated<QuotationStatus>;
  customer_id: string;
  contact_id: string | null;
  opportunity_id: string | null;
  /** The deal (tenders row) this quotation belongs to. */
  tender_id: string | null;
  project_name: string;
  project_reference: string | null;
  customer_reference: string | null;
  quote_date: DateCol;
  validity_days: Generated<number>;
  currency: Generated<string>;
  fx_rates: Json<Record<string, string>>;
  vat_rate: NumericDefault;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_terms: string | null;
  warranty_terms: string | null;
  notes: string | null;
  /** Proposal summary printed on the quotation's summary page. */
  summary: string | null;
  internal_notes: string | null;
  contact_email: string | null;
  salesperson_id: string | null;
  approval_amount: NumericNullable;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  sent_at: TimestampNullable;
  sent_document_id: string | null;
  /** Follow-up reminders 7 and 14 days after sending (migration 0036). */
  follow_up_7_at: TimestampNullable;
  follow_up_14_at: TimestampNullable;
  accepted_option_id: string | null;
  declined_reason: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** The OneDrive path of the costing workbook behind the quote, if any. */
  workbook_path: string | null;
  costing_sheet_id: string | null;
  costing_hash: string | null;
  costing_applied_at: TimestampNullable;
  costing_echo: Generated<boolean>;
  /** Why the lines need a person's check (taken from a tab that differs from the quote). */
  lines_review: string | null;
  lines_checked_by: string | null;
  lines_checked_at: TimestampNullable;
  includes_installation: Generated<boolean>;
}

export interface QuotationOptionsTable {
  id: Generated<string>;
  quotation_id: string;
  sort: number;
  name: string;
  description: string | null;
  price_basis: Generated<'delivered' | 'ex_works'>;
  discount_pct: NumericDefault;
  discount_label: string | null;
  cost_ex_works: NumericDefault;
  cost_delivered: NumericDefault;
  price_ex_works: NumericDefault;
  subtotal: NumericDefault;
  discount_amount: NumericDefault;
  net_total: NumericDefault;
  vat_amount: NumericDefault;
  grand_total: NumericDefault;
  margin_pct: NumericNullable;
  /** Marked "Recommended" on the printed summary page. */
  recommended: Generated<boolean>;
  /** Key figures for the summary page, one "Label: value" per line. */
  highlights: string | null;
  /** The costing tab of the workbook this option was read from. */
  source_tab: string | null;
  /** The reading of the archived quote PDF its items came from (PDF_READ), if any. */
  pdf_read: number | null;
}

export interface QuotationSectionsTable {
  id: Generated<string>;
  option_id: string;
  sort: number;
  title: string;
  description: string | null;
  price_display: Generated<'lump_sum' | 'itemized'>;
}

export interface QuotationLinesTable {
  id: Generated<string>;
  section_id: string;
  sort: number;
  product_id: string | null;
  model: string | null;
  description: string;
  client_reference: string | null;
  quantity: Numeric;
  uom: Generated<string>;
  print_mode: Generated<'show' | 'hidden'>;
  cost_method: Generated<'manual' | 'percent_of_cogs'>;
  cost_percent: NumericNullable;
  unit_cost: NumericDefault;
  cost_currency: Generated<string>;
  supplier_discount_pct: NumericDefault;
  shipping_pct: NumericDefault;
  margin_pct: NumericDefault;
  unit_price_override: NumericNullable;
  unit_cost_ex_works: NumericDefault;
  unit_cost_delivered: NumericDefault;
  unit_price: NumericDefault;
  line_cost: NumericDefault;
  line_total: NumericDefault;
  /** The line's place in its costing tab of the workbook. */
  source_ref: number | null;
  /** Made at go-live to carry a quoted price until the quote's items are known. */
  stand_in: Generated<boolean>;
  line_type: LineType | null;
}

export interface SalesOrdersTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  status: Generated<'confirmed' | 'in_progress' | 'completed' | 'cancelled'>;
  customer_id: string;
  contact_id: string | null;
  opportunity_id: string | null;
  quotation_id: string;
  quotation_option_id: string;
  quotation_number: string;
  quotation_revision: number;
  approval_request_id: string | null;
  project_name: string;
  project_reference: string | null;
  customer_po_number: string | null;
  customer_po_date: DateNullable;
  order_date: DateCol;
  requested_delivery: DateNullable;
  currency: Generated<string>;
  vat_rate: Numeric;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_terms: string | null;
  warranty_terms: string | null;
  subtotal: Numeric;
  discount_amount: Numeric;
  net_total: Numeric;
  vat_amount: Numeric;
  grand_total: Numeric;
  cost_total: Numeric;
  notes: string | null;
  credit_release_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  acknowledged_at: TimestampNullable;
  includes_installation: Generated<boolean>;
  customer_po_amount: NumericNullable;
  po_difference_reason: string | null;
  /** Order review (G3, SO-1): the PO compared with the quote point by point. */
  review_checklist: JsonNullable<OrderReviewRecord[]>;
  reviewed_by: string | null;
  reviewed_at: TimestampNullable;
}

export interface OrderReviewRecord {
  key: string;
  label: string;
  matches: boolean;
  note: string | null;
}

export interface SalesOrderLinesTable {
  id: Generated<string>;
  sales_order_id: string;
  line_no: number;
  section_title: string | null;
  product_id: string | null;
  model: string | null;
  description: string;
  quantity: Numeric;
  uom: string;
  unit_price: Numeric;
  line_total: Numeric;
  unit_cost: Numeric;
  line_cost: Numeric;
  delivered_qty: NumericDefault;
  invoiced_qty: NumericDefault;
  /** Copied from a quote's go-live stand-in line: the order's items are not known yet. */
  stand_in: Generated<boolean>;
  line_type: LineType | null;
  unit_cost_ex_works: NumericNullable;
  /** Added by this approved variation order (PRJ-2). */
  variation_order_id: string | null;
}

// ---------------------------------------------------------------------------
// Phase 3: supply chain
// ---------------------------------------------------------------------------

type Created = ColumnType<Date, Date | string | undefined, never>;

export type SupplierStatus = 'prospective' | 'approved' | 'on_hold' | 'blocked';

export interface SuppliersTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  name_ar: string | null;
  status: Generated<SupplierStatus>;
  category: string | null;
  country: string | null;
  vat_trn: string | null;
  vat_trn_as_printed: string | null;
  vat_trn_issue: string | null;
  trade_license_no: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  address: Json<Record<string, unknown>>;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  currency: Generated<string>;
  payment_terms: string | null;
  incoterms: string | null;
  lead_time_days: number | null;
  rating: number | null;
  bank_details: Json<Record<string, unknown>>;
  bank_changed_at: TimestampNullable;
  bank_changed_by: string | null;
  bank_verified_at: TimestampNullable;
  bank_verified_by: string | null;
  bank_verify_note: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  quality_status: Generated<SupplierQualityStatus>;
  quality_score: NumericNullable;
  quality_evaluated_on: DateNullable;
  quality_next_review: DateNullable;
  updated_at: Timestamp;
  /** Who in Finance put the supplier on the approved vendor list (PUR-4). */
  approved_by: string | null;
  approved_at: TimestampNullable;
  approval_note: string | null;
}

export interface SupplierItemsTable {
  id: Generated<string>;
  company_id: string;
  supplier_id: string;
  product_id: string;
  supplier_sku: string | null;
  unit_price: Numeric;
  currency: string;
  min_order_qty: NumericDefault;
  lead_time_days: number | null;
  is_preferred: Generated<boolean>;
  valid_until: DateNullable;
  updated_at: Timestamp;
}

export interface WarehousesTable {
  id: Generated<string>;
  company_id: string;
  site_id: string | null;
  code: string;
  name: string;
  is_active: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type LocationKind = 'receiving' | 'storage' | 'quarantine' | 'rejected' | 'shipping';

export interface LocationsTable {
  id: Generated<string>;
  company_id: string;
  warehouse_id: string;
  code: string;
  name: string | null;
  kind: Generated<LocationKind>;
  zone: string | null;
  rack: string | null;
  shelf: string | null;
  bin: string | null;
  barcode: string;
  is_active: Generated<boolean>;
  created_at: Timestamp;
}

export interface LotsTable {
  id: Generated<string>;
  company_id: string;
  product_id: string;
  lot_no: string;
  supplier_lot: string | null;
  expiry_date: DateNullable;
  supplier_id: string | null;
  created_at: Timestamp;
}

export type SerialStatus = 'in_stock' | 'issued' | 'returned_to_supplier' | 'scrapped';

export interface SerialsTable {
  id: Generated<string>;
  company_id: string;
  product_id: string;
  serial_no: string;
  lot_id: string | null;
  status: Generated<SerialStatus>;
  location_id: string | null;
  supplier_id: string | null;
  sales_order_id: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface SerialGenealogyTable {
  id: Generated<string>;
  company_id: string;
  parent_serial_id: string;
  component_product_id: string;
  component_lot_id: string | null;
  component_serial_id: string | null;
  quantity: Numeric;
  production_order_id: string | null;
  recorded_at: Timestamp;
}

export type MoveType =
  | 'receipt'
  | 'inspection'
  | 'transfer'
  | 'issue'
  | 'adjustment'
  | 'supplier_return'
  | 'production_issue'
  | 'production_receipt';

export interface StockMovesTable {
  id: Generated<string>;
  company_id: string;
  moved_at: Created;
  move_type: MoveType;
  product_id: string;
  lot_id: string | null;
  serial_id: string | null;
  from_location_id: string | null;
  to_location_id: string | null;
  quantity: Numeric;
  uom: string;
  unit_cost: NumericDefault;
  value: NumericDefault;
  source_type: string;
  source_id: string;
  source_line_id: string | null;
  source_number: string | null;
  sales_order_id: string | null;
  sales_order_line_id: string | null;
  project_reference: string | null;
  reason: string | null;
  created_by: string | null;
}

export interface StockBalancesTable {
  id: Generated<string>;
  company_id: string;
  product_id: string;
  location_id: string;
  lot_id: string | null;
  quantity: NumericDefault;
  updated_at: Timestamp;
}

export interface StockValuationTable {
  company_id: string;
  product_id: string;
  quantity: NumericDefault;
  value: NumericDefault;
  average_cost: NumericDefault;
  updated_at: Timestamp;
}

export interface StockReservationsTable {
  id: Generated<string>;
  company_id: string;
  product_id: string;
  warehouse_id: string;
  sales_order_id: string | null;
  sales_order_line_id: string | null;
  quantity: Numeric;
  issued_qty: NumericDefault;
  status: Generated<'active' | 'consumed' | 'released'>;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ReorderRulesTable {
  id: Generated<string>;
  company_id: string;
  product_id: string;
  warehouse_id: string;
  min_qty: Numeric;
  reorder_qty: Numeric;
  is_active: Generated<boolean>;
  updated_at: Timestamp;
}

export type RequisitionStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'partially_ordered'
  | 'ordered'
  | 'cancelled';

export interface PurchaseRequisitionsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  status: Generated<RequisitionStatus>;
  title: string;
  requested_by: string;
  department_id: string | null;
  needed_by: DateNullable;
  warehouse_id: string | null;
  sales_order_id: string | null;
  project_reference: string | null;
  source: Generated<'manual' | 'sales_order' | 'reorder'>;
  estimated_total: NumericDefault;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  notes: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PurchaseRequisitionLinesTable {
  id: Generated<string>;
  requisition_id: string;
  line_no: number;
  product_id: string | null;
  description: string;
  quantity: Numeric;
  uom: Generated<string>;
  estimated_unit_cost: NumericDefault;
  suggested_supplier_id: string | null;
  needed_by: DateNullable;
  sales_order_line_id: string | null;
  bom_id: string | null;
  ordered_qty: NumericDefault;
  notes: string | null;
}

export interface RfqsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  status: Generated<'draft' | 'sent' | 'awarded' | 'cancelled'>;
  title: string;
  requisition_id: string | null;
  response_due: DateNullable;
  notes: string | null;
  awarded_at: TimestampNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface RfqLinesTable {
  id: Generated<string>;
  rfq_id: string;
  line_no: number;
  product_id: string | null;
  description: string;
  quantity: Numeric;
  uom: Generated<string>;
  requisition_line_id: string | null;
}

export interface RfqSuppliersTable {
  id: Generated<string>;
  rfq_id: string;
  supplier_id: string;
  status: Generated<'invited' | 'quoted' | 'declined' | 'awarded' | 'not_awarded'>;
  quote_reference: string | null;
  quote_date: DateNullable;
  valid_until: DateNullable;
  currency: string | null;
  fx_rate: NumericNullable;
  lead_time_days: number | null;
  payment_terms: string | null;
  incoterms: string | null;
  notes: string | null;
}

export interface RfqQuoteLinesTable {
  id: Generated<string>;
  rfq_supplier_id: string;
  rfq_line_id: string;
  unit_price: Numeric;
  lead_time_days: number | null;
  notes: string | null;
}

export type PurchaseOrderStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'issued'
  | 'partially_received'
  | 'received'
  | 'closed'
  | 'cancelled';

export interface PurchaseOrdersTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  revision: Generated<number>;
  status: Generated<PurchaseOrderStatus>;
  supplier_id: string;
  order_date: DateCol;
  expected_delivery: DateNullable;
  warehouse_id: string;
  currency: string;
  fx_rate: NumericDefault;
  vat_rate: NumericDefault;
  incoterms: string | null;
  payment_terms: string | null;
  delivery_address: string | null;
  supplier_reference: string | null;
  requisition_id: string | null;
  rfq_id: string | null;
  sales_order_id: string | null;
  project_id: string | null;
  project_reference: string | null;
  subtotal: NumericDefault;
  vat_amount: NumericDefault;
  total: NumericDefault;
  total_base: NumericDefault;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  issued_at: TimestampNullable;
  issued_document_id: string | null;
  notes: string | null;
  internal_notes: string | null;
  buyer_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** Why fewer quotes than the rule asks for were obtained (PUR-2). */
  single_source_reason: string | null;
}

/** Purchasing rules per company (PUR-2). */
export interface ProcurementSettingsTable {
  company_id: string;
  min_quotes: Generated<number>;
  quotes_required_from: NumericDefault;
  updated_by: string | null;
  updated_at: Generated<Date>;
}

export interface PurchaseOrderLinesTable {
  id: Generated<string>;
  purchase_order_id: string;
  line_no: number;
  product_id: string | null;
  supplier_sku: string | null;
  description: string;
  quantity: Numeric;
  uom: Generated<string>;
  unit_price: Numeric;
  line_total: NumericDefault;
  received_qty: NumericDefault;
  billed_qty: NumericDefault;
  requisition_line_id: string | null;
  rfq_line_id: string | null;
  sales_order_line_id: string | null;
  expected_delivery: DateNullable;
}

export interface GoodsReceiptsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  purchase_order_id: string;
  supplier_id: string;
  warehouse_id: string;
  received_at: Timestamp;
  delivery_note: string | null;
  landed_costs: Json<{ kind: string; amount: string }[]>;
  landed_cost_total: NumericDefault;
  notes: string | null;
  received_by: string | null;
  created_at: Timestamp;
}

export type InspectionStatus = 'not_required' | 'pending' | 'passed' | 'failed' | 'partial';

export interface GoodsReceiptLinesTable {
  id: Generated<string>;
  goods_receipt_id: string;
  line_no: number;
  purchase_order_line_id: string;
  product_id: string;
  quantity: Numeric;
  uom: string;
  location_id: string | null;
  lot_id: string | null;
  serial_ids: ColumnType<string[], string[] | undefined, string[]>;
  unit_cost: Numeric;
  landed_cost: NumericDefault;
  inspection_status: Generated<InspectionStatus>;
  accepted_qty: NumericDefault;
  rejected_qty: NumericDefault;
  returned_qty: NumericDefault;
  inspection_notes: string | null;
  inspected_by: string | null;
  inspected_at: TimestampNullable;
  put_away_qty: NumericDefault;
}

export interface StockTransfersTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  notes: string | null;
  posted_by: string | null;
  posted_at: Timestamp;
}

export interface GoodsIssuesTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  sales_order_id: string | null;
  project_reference: string | null;
  issued_to: string | null;
  notes: string | null;
  posted_by: string | null;
  posted_at: Timestamp;
  delivery_address: Generated<string | null>;
  received_by_name: Generated<string | null>;
  received_on: DateNullable;
  pod_document_id: Generated<string | null>;
  pod_recorded_by: Generated<string | null>;
  pod_recorded_at: TimestampNullable;
}

export type AdjustmentStatus =
  'draft' | 'pending_approval' | 'approved' | 'rejected' | 'posted' | 'cancelled';

export interface StockAdjustmentsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  status: Generated<AdjustmentStatus>;
  warehouse_id: string;
  reason: string;
  count_session_id: string | null;
  value_change: NumericDefault;
  approval_amount: NumericDefault;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  posted_at: TimestampNullable;
  posted_by: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface StockAdjustmentLinesTable {
  id: Generated<string>;
  adjustment_id: string;
  line_no: number;
  product_id: string;
  location_id: string;
  lot_id: string | null;
  serial_id: string | null;
  quantity_change: Numeric;
  unit_cost: NumericNullable;
  notes: string | null;
}

export interface CountSessionsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  status: Generated<'open' | 'completed' | 'cancelled'>;
  warehouse_id: string;
  location_id: string | null;
  adjustment_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  completed_at: TimestampNullable;
}

export interface CountLinesTable {
  id: Generated<string>;
  count_session_id: string;
  product_id: string;
  location_id: string;
  lot_id: string | null;
  system_qty: Numeric;
  counted_qty: NumericNullable;
  counted_by: string | null;
  counted_at: TimestampNullable;
}

export interface DomainEventsTable {
  id: Generated<string>;
  company_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Json<Record<string, unknown>>;
  occurred_at: Timestamp;
  published_at: TimestampNullable;
  /** Position in the company's event feed (strictly increasing). */
  seq: ColumnType<string, never, never>;
  attempts: Generated<number>;
  last_error: string | null;
}

// ---------------------------------------------------------------------------
// Reporting views (read-only, migration 0006)
// ---------------------------------------------------------------------------
type ReadOnly<T> = ColumnType<T, never, never>;
export interface RevenueMonthlyView {
  company_id: ReadOnly<string>;
  month: ReadOnly<string>;
  revenue: ReadOnly<string>;
  invoice_count: ReadOnly<string>;
}
export interface ReceivablesOpenView {
  company_id: ReadOnly<string>;
  invoice_id: ReadOnly<string>;
  number: ReadOnly<string | null>;
  customer_id: ReadOnly<string>;
  invoice_date: ReadOnly<string>;
  due_date: ReadOnly<string | null>;
  balance: ReadOnly<string>;
  days_overdue: ReadOnly<number>;
}
export interface PayablesOpenView {
  company_id: ReadOnly<string>;
  bill_id: ReadOnly<string>;
  number: ReadOnly<string>;
  supplier_id: ReadOnly<string>;
  bill_date: ReadOnly<string>;
  due_date: ReadOnly<string | null>;
  balance: ReadOnly<string>;
}
export interface PipelineByStageView {
  company_id: ReadOnly<string>;
  stage: ReadOnly<OpportunityStage>;
  opportunity_count: ReadOnly<string>;
  value: ReadOnly<string>;
  weighted_value: ReadOnly<string>;
}
export interface OrderBacklogView {
  company_id: ReadOnly<string>;
  sales_order_id: ReadOnly<string>;
  number: ReadOnly<string>;
  customer_id: ReadOnly<string>;
  order_date: ReadOnly<string>;
  requested_delivery: ReadOnly<string | null>;
  order_value: ReadOnly<string>;
}

export interface ProductionOrdersTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  status: Generated<'planned' | 'released' | 'in_progress' | 'completed' | 'cancelled'>;
  product_id: string;
  bom_id: string | null;
  quantity: Numeric;
  due_date: DateNullable;
  warehouse_id: string | null;
  sales_order_id: string | null;
  sales_order_line_id: string | null;
  project_reference: string | null;
  mes_reference: string | null;
  created_at: Timestamp;
  notes: string | null;
  created_by: string | null;
  released_at: TimestampNullable;
  released_by: string | null;
  quantity_done: NumericDefault;
  material_cost: NumericDefault;
  fat_result: 'passed' | 'failed' | null;
  fat_at: TimestampNullable;
  fat_by: string | null;
  fat_document_id: string | null;
  fat_notes: string | null;
  completed_at: TimestampNullable;
  unit_cost: NumericNullable;
  updated_at: Generated<Date>;
}

export interface ProductionOrderComponentsTable {
  id: Generated<string>;
  production_order_id: string;
  product_id: string;
  quantity_required: Numeric;
  quantity_issued: NumericDefault;
}

export interface InventorySettingsTable {
  company_id: string;
  inspect_categories: Generated<string[]>;
  inspect_project_goods: Generated<boolean>;
  updated_by: string | null;
  updated_at: Generated<Date>;
}

export interface InstallationCheckItem {
  item: string;
  done: boolean;
  by?: string | null;
  at?: string | null;
  note?: string | null;
}

export interface ProjectInstallationsTable {
  project_id: string;
  checklist: Json<InstallationCheckItem[]>;
  started_at: Generated<Date>;
  started_by: string | null;
  signed_off_at: TimestampNullable;
  signed_off_by: string | null;
  customer_signatory: string | null;
  sign_off_document_id: string | null;
  updated_at: Generated<Date>;
}

export interface ProjectSnagsTable {
  id: Generated<string>;
  project_id: string;
  description: string;
  location: string | null;
  status: Generated<'open' | 'closed'>;
  raised_by: string | null;
  raised_at: Generated<Date>;
  closed_by: string | null;
  closed_at: TimestampNullable;
  closing_note: string | null;
}

// ---------------------------------------------------------------------------
// Phase 4: projects and finance
// ---------------------------------------------------------------------------

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export interface AccountsTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  type: AccountType;
  subtype: string;
  parent_id: string | null;
  is_postable: Generated<boolean>;
  is_active: Generated<boolean>;
  description: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface AccountMappingsTable {
  company_id: string;
  key: string;
  account_id: string;
  updated_at: Timestamp;
}

export interface FinanceSettingsTable {
  company_id: string;
  default_emirate: Generated<string>;
  price_tolerance_pct: NumericDefault;
  customer_terms_days: Generated<number>;
  supplier_terms_days: Generated<number>;
  lock_date: DateNullable;
  invoice_footer: string | null;
  bank_details: string | null;
  updated_at: Timestamp;
}

export interface FiscalPeriodsTable {
  id: Generated<string>;
  company_id: string;
  fiscal_year: number;
  period_no: number;
  start_date: string;
  end_date: string;
  status: Generated<'open' | 'closed'>;
  closed_by: string | null;
  closed_at: TimestampNullable;
}

export type TaxKind = 'standard' | 'zero' | 'exempt' | 'reverse_charge' | 'import' | 'out_of_scope';

export interface TaxCodesTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  direction: 'output' | 'input';
  kind: TaxKind;
  rate: NumericDefault;
  is_active: Generated<boolean>;
  created_at: Timestamp;
}

export type ProjectStatus =
  'draft' | 'pending_approval' | 'active' | 'on_hold' | 'completed' | 'closed' | 'cancelled';

export interface ProjectsTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  status: Generated<ProjectStatus>;
  customer_id: string | null;
  sales_order_id: string | null;
  project_manager_id: string | null;
  site_id: string | null;
  location: string | null;
  start_date: DateNullable;
  end_date: DateNullable;
  contract_value: NumericDefault;
  budget_cost: NumericDefault;
  approved_budget_cost: NumericNullable;
  budget_revision: Generated<number>;
  budget_approved_at: TimestampNullable;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  description: string | null;
  tender_id: string | null;
  stage: Generated<ProjectStage>;
  stage_changed_at: TimestampNullable;
  includes_installation: Generated<boolean>;
  dlp_ends_on: DateNullable;
  closed_at: TimestampNullable;
  retention_pct: NumericDefault;
  revenue_released_at: TimestampNullable;
  /** PRJ-4/MFG-4: the customer approves shop drawings before stage 3 and production. */
  drawings_required: Generated<boolean>;
  drawings_note: string | null;
  drawings_set_by: string | null;
  drawings_set_at: TimestampNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type SubmittalKind =
  'shop_drawing' | 'technical' | 'sample' | 'method_statement' | 'as_built' | 'other';

export type SubmittalStatus =
  | 'draft'
  | 'submitted'
  | 'approved'
  | 'approved_as_noted'
  | 'revise_resubmit'
  | 'rejected'
  | 'withdrawn';

/** PRJ-4: what is sent to the customer for approval, one row per revision. */
export interface ProjectSubmittalsTable {
  id: Generated<string>;
  company_id: string;
  project_id: string;
  number: string;
  revision: Generated<number>;
  kind: SubmittalKind;
  title: string;
  product_id: string | null;
  status: Generated<SubmittalStatus>;
  submitted_on: DateNullable;
  due_on: DateNullable;
  submitted_by: string | null;
  document_id: string | null;
  responded_on: DateNullable;
  response_by: string | null;
  response_note: string | null;
  response_document_id: string | null;
  recorded_by: string | null;
  overdue_notified_at: TimestampNullable;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** 1 Kick-off … 9 Closed (docs/standards.md). */
export type ProjectStage = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export type WbsCategory =
  'materials' | 'labour' | 'subcontract' | 'equipment' | 'engineering' | 'logistics' | 'other';

export interface ProjectWbsTable {
  id: Generated<string>;
  project_id: string;
  parent_id: string | null;
  code: string;
  name: string;
  category: Generated<WbsCategory>;
  budget_cost: NumericDefault;
  approved_budget_cost: NumericNullable;
  sort_order: Generated<number>;
}

export interface ProjectMilestonesTable {
  id: Generated<string>;
  project_id: string;
  wbs_id: string | null;
  name: string;
  due_date: DateNullable;
  billing_pct: NumericNullable;
  amount: NumericNullable;
  status: Generated<'planned' | 'achieved' | 'invoiced'>;
  achieved_at: DateNullable;
  invoice_id: string | null;
  sort_order: Generated<number>;
  notes: string | null;
  stage: number | null;
  proof_document_id: string | null;
  proof_goods_issue_id: string | null;
  achieved_by: string | null;
  proof_kind: ProofKind | null;
}

export type LineType = 'product' | 'custom' | 'bought_in' | 'service';

export type ProofKind =
  | 'contract'
  | 'drawing'
  | 'delivery'
  | 'tc_certificate'
  | 'handover_certificate'
  | 'dlp_certificate'
  | 'any';

export type JournalStatus =
  'draft' | 'pending_approval' | 'approved' | 'rejected' | 'posted' | 'cancelled';

export interface JournalsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  journal_date: string;
  period_id: string | null;
  kind: Generated<'system' | 'manual' | 'opening' | 'reversal'>;
  status: Generated<JournalStatus>;
  source_type: string | null;
  source_id: string | null;
  source_number: string | null;
  description: string;
  reference: string | null;
  total: NumericDefault;
  txid: string | null;
  reversal_of: string | null;
  reversed_by: string | null;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  posted_at: TimestampNullable;
  posted_by: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type PartyType = 'customer' | 'supplier';

export interface JournalLinesTable {
  id: Generated<string>;
  journal_id: string;
  line_no: number;
  account_id: string;
  debit: NumericDefault;
  credit: NumericDefault;
  description: string | null;
  party_type: PartyType | null;
  party_id: string | null;
  project_id: string | null;
  wbs_id: string | null;
  department_id: string | null;
  tax_code_id: string | null;
}

export interface GlEntriesTable {
  id: Generated<string>;
  company_id: string;
  journal_id: string;
  line_no: number;
  posting_date: string;
  period_id: string;
  account_id: string;
  debit: NumericDefault;
  credit: NumericDefault;
  description: string | null;
  currency: Generated<string>;
  amount_currency: NumericNullable;
  fx_rate: NumericDefault;
  party_type: PartyType | null;
  party_id: string | null;
  project_id: string | null;
  wbs_id: string | null;
  department_id: string | null;
  tax_code_id: string | null;
  is_tax: Generated<boolean>;
  cost_category: string | null;
  source_type: string | null;
  source_id: string | null;
  created_at: Timestamp;
}

export type InvoiceStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'posted'
  | 'partially_paid'
  | 'paid'
  | 'cancelled';

export interface CustomerInvoicesTable {
  id: Generated<string>;
  company_id: string;
  number: string | null;
  kind: Generated<'invoice' | 'credit_note'>;
  status: Generated<InvoiceStatus>;
  customer_id: string;
  sales_order_id: string | null;
  project_id: string | null;
  milestone_id: string | null;
  goods_issue_id: string | null;
  milestone_exception: string | null;
  milestone_exception_by: string | null;
  milestone_exception_at: TimestampNullable;
  revenue_deferred: Generated<boolean>;
  revenue_released_at: TimestampNullable;
  revenue_release_journal_id: string | null;
  original_invoice_id: string | null;
  invoice_date: DateCol;
  due_date: DateNullable;
  currency: Generated<string>;
  fx_rate: NumericDefault;
  emirate: string | null;
  customer_trn: string | null;
  customer_reference: string | null;
  payment_terms: string | null;
  subtotal: NumericDefault;
  vat_amount: NumericDefault;
  total: NumericDefault;
  total_base: NumericDefault;
  amount_paid: NumericDefault;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  journal_id: string | null;
  document_id: string | null;
  notes: string | null;
  reason: string | null;
  posted_at: TimestampNullable;
  posted_by: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  retention_amount: NumericDefault;
  retention_released_at: TimestampNullable;
  retention_release_journal_id: string | null;
}

export interface CustomerInvoiceLinesTable {
  id: Generated<string>;
  invoice_id: string;
  line_no: number;
  description: string;
  quantity: Numeric;
  uom: Generated<string>;
  unit_price: Numeric;
  line_total: NumericDefault;
  tax_code_id: string;
  vat_amount: NumericDefault;
  account_id: string;
  project_id: string | null;
  wbs_id: string | null;
  sales_order_line_id: string | null;
}

export type BillStatus = 'draft' | 'posted' | 'partially_paid' | 'paid' | 'cancelled';

export interface VendorBillsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  kind: Generated<'bill' | 'debit_note'>;
  status: Generated<BillStatus>;
  supplier_id: string;
  supplier_invoice_no: string;
  purchase_order_id: string | null;
  project_id: string | null;
  bill_date: DateCol;
  due_date: DateNullable;
  currency: Generated<string>;
  fx_rate: NumericDefault;
  subtotal: NumericDefault;
  vat_amount: NumericDefault;
  total: NumericDefault;
  total_base: NumericDefault;
  amount_paid: NumericDefault;
  match_issues: Json<{ line_no: number; issue: string }[]>;
  journal_id: string | null;
  notes: string | null;
  posted_at: TimestampNullable;
  posted_by: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface VendorBillLinesTable {
  id: Generated<string>;
  bill_id: string;
  line_no: number;
  description: string;
  purchase_order_line_id: string | null;
  quantity: Numeric;
  unit_price: Numeric;
  line_total: NumericDefault;
  tax_code_id: string;
  vat_amount: NumericDefault;
  account_id: string | null;
  project_id: string | null;
  wbs_id: string | null;
}

export interface BankAccountsTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  bank_name: string | null;
  iban: string | null;
  account_no: string | null;
  swift: string | null;
  currency: Generated<string>;
  account_id: string;
  is_active: Generated<boolean>;
  created_at: Timestamp;
}

export type PaymentStatus =
  'draft' | 'pending_approval' | 'approved' | 'rejected' | 'posted' | 'cancelled';

export interface PaymentsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  direction: 'in' | 'out';
  status: Generated<PaymentStatus>;
  party_type: PartyType;
  party_id: string;
  bank_account_id: string;
  payment_date: DateCol;
  currency: string;
  fx_rate: NumericDefault;
  amount: Numeric;
  amount_base: NumericDefault;
  allocated: NumericDefault;
  method: Generated<'bank_transfer' | 'cheque' | 'cash' | 'card'>;
  reference: string | null;
  notes: string | null;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  journal_id: string | null;
  posted_at: TimestampNullable;
  posted_by: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PaymentAllocationsTable {
  id: Generated<string>;
  company_id: string;
  payment_id: string | null;
  credit_note_id: string | null;
  invoice_id: string | null;
  bill_id: string | null;
  amount: Numeric;
  fx_difference: NumericDefault;
  applied: Generated<boolean>;
  created_at: Timestamp;
}

export interface BankStatementsTable {
  id: Generated<string>;
  company_id: string;
  bank_account_id: string;
  statement_date: string;
  opening_balance: NumericNullable;
  closing_balance: NumericNullable;
  file_name: string | null;
  line_count: Generated<number>;
  imported_by: string | null;
  created_at: Timestamp;
}

export interface BankStatementLinesTable {
  id: Generated<string>;
  statement_id: string;
  bank_account_id: string;
  line_date: string;
  description: string;
  reference: string | null;
  amount: Numeric;
  status: Generated<'unmatched' | 'matched' | 'ignored'>;
  matched_by: string | null;
  matched_at: TimestampNullable;
}

export interface BankMatchesTable {
  statement_line_id: string;
  gl_entry_id: string;
}

export type AssetStatus = 'draft' | 'active' | 'fully_depreciated' | 'disposed';

export interface FixedAssetsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  name: string;
  category: string;
  status: Generated<AssetStatus>;
  acquisition_date: string;
  in_service_date: string;
  cost: Numeric;
  salvage_value: NumericDefault;
  useful_life_months: number;
  method: Generated<'straight_line'>;
  asset_account_id: string;
  accumulated_account_id: string;
  expense_account_id: string;
  accumulated_depreciation: NumericDefault;
  depreciated_through: DateNullable;
  department_id: string | null;
  project_id: string | null;
  vendor_bill_id: string | null;
  serial_no: string | null;
  location: string | null;
  acquisition_journal_id: string | null;
  disposed_at: DateNullable;
  disposal_proceeds: NumericNullable;
  disposal_journal_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface DepreciationRunsTable {
  id: Generated<string>;
  company_id: string;
  period_id: string;
  period_end: string;
  total: NumericDefault;
  asset_count: Generated<number>;
  journal_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

export interface DepreciationLinesTable {
  run_id: string;
  asset_id: string;
  amount: Numeric;
}

export interface VatReturnsTable {
  id: Generated<string>;
  company_id: string;
  period_start: string;
  period_end: string;
  status: Generated<'draft' | 'filed'>;
  boxes: Json<Record<string, unknown>>;
  output_vat: NumericDefault;
  input_vat: NumericDefault;
  net_vat: NumericDefault;
  filing_reference: string | null;
  filed_at: TimestampNullable;
  filed_by: string | null;
  journal_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

// ---------------------------------------------------------------------------
// Phase 5: HR
// ---------------------------------------------------------------------------

type Smallints = ColumnType<number[], number[] | undefined, number[]>;

export interface HrSettingsTable {
  company_id: string;
  weekend_days: Smallints;
  hours_per_day: NumericDefault;
  daily_rate_divisor: NumericDefault;
  ot_rate_normal: NumericDefault;
  ot_rate_night: NumericDefault;
  ot_rate_rest_day: NumericDefault;
  annual_leave_basis: Generated<'calendar' | 'working'>;
  max_carry_forward_days: NumericDefault;
  probation_months: Generated<number>;
  payroll_mode: Generated<'provider' | 'in_house'>;
  provider_tolerance: NumericDefault;
  leave_accrual_basis: Generated<'basic' | 'gross'>;
  salary_change_alert_pct: NumericDefault;
  wps_employer_id: string | null;
  wps_bank_routing: string | null;
  wps_employer_reference: string | null;
  document_alert_days: Generated<number>;
  retention_years_after_exit: Generated<number>;
  updated_at: Timestamp;
}

export interface HrGradesTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  min_salary: NumericNullable;
  max_salary: NumericNullable;
  is_active: Generated<boolean>;
}

export interface PublicHolidaysTable {
  id: Generated<string>;
  company_id: string;
  holiday: string;
  name: string;
}

export interface PayTier {
  days: number;
  pct: number;
}

export interface LeaveTypesTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  accrual: 'statutory_annual' | 'yearly' | 'none';
  days_per_year: NumericDefault;
  pay_tiers: Json<PayTier[]>;
  day_basis: Generated<'calendar' | 'working'>;
  requires_document: Generated<boolean>;
  unpaid_in_probation: Generated<boolean>;
  gender: 'female' | 'male' | null;
  is_active: Generated<boolean>;
}

export type EmployeeStatus = 'onboarding' | 'active' | 'on_notice' | 'terminated';
export type ExitReason =
  'resignation' | 'termination' | 'end_of_contract' | 'retirement' | 'death' | 'other';
export type PaymentMethodHr = 'wps_bank' | 'wps_exchange' | 'cash' | 'non_wps';

export interface EmployeesTable {
  id: Generated<string>;
  company_id: string;
  employee_no: string;
  user_id: string | null;
  first_name: string;
  last_name: string;
  full_name_ar: string | null;
  work_email: string | null;
  personal_email: string | null;
  phone: string | null;
  nationality: string | null;
  gender: 'female' | 'male' | null;
  date_of_birth: DateNullable;
  marital_status: string | null;
  home_address: string | null;
  emergency_contact: string | null;
  department_id: string | null;
  site_id: string | null;
  job_title: string | null;
  grade_id: string | null;
  manager_id: string | null;
  join_date: string;
  probation_end: DateNullable;
  contract_type: Generated<'limited' | 'unlimited' | 'part_time' | 'temporary'>;
  contract_end: DateNullable;
  status: Generated<EmployeeStatus>;
  exit_reason: ExitReason | null;
  last_working_day: DateNullable;
  basic_salary: NumericDefault;
  housing_allowance: NumericDefault;
  transport_allowance: NumericDefault;
  other_allowance: NumericDefault;
  payment_method: Generated<PaymentMethodHr>;
  bank_name: string | null;
  iban: string | null;
  wps_routing_code: string | null;
  mol_person_id: string | null;
  work_permit_no: string | null;
  cost_project_id: string | null;
  notes: string | null;
  anonymised_at: TimestampNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface EmployeeSalaryHistoryTable {
  id: Generated<string>;
  company_id: string;
  employee_id: string;
  effective_date: string;
  basic_salary: Numeric;
  housing_allowance: Numeric;
  transport_allowance: Numeric;
  other_allowance: Numeric;
  reason: string | null;
  changed_by: string | null;
  created_at: Timestamp;
}

export type EmployeeDocType =
  | 'passport'
  | 'visa'
  | 'emirates_id'
  | 'labour_card'
  | 'work_permit'
  | 'medical_insurance'
  | 'driving_licence'
  | 'contract'
  | 'certificate'
  | 'other';

export interface EmployeeDocumentsTable {
  id: Generated<string>;
  company_id: string;
  employee_id: string;
  doc_type: EmployeeDocType;
  number: string | null;
  issue_date: DateNullable;
  expiry_date: DateNullable;
  issuing_country: string | null;
  document_id: string | null;
  notes: string | null;
  alerted_at: TimestampNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type AttendanceStatus = 'present' | 'absent' | 'late' | 'leave' | 'holiday' | 'weekend';

export interface AttendanceRecordsTable {
  id: Generated<string>;
  company_id: string;
  employee_id: string;
  work_date: string;
  check_in: TimestampNullable;
  check_out: TimestampNullable;
  hours_worked: NumericDefault;
  status: Generated<AttendanceStatus>;
  source: Generated<'manual' | 'device' | 'import'>;
  notes: string | null;
  updated_by: string | null;
  updated_at: Timestamp;
}

export type HrRequestStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'cancelled';

export interface LeaveRequestsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  employee_id: string;
  leave_type_id: string;
  start_date: string;
  end_date: string;
  half_day: Generated<boolean>;
  days: Numeric;
  reason: string | null;
  status: Generated<HrRequestStatus>;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  document_id: string | null;
  cancel_reason: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface LeaveAdjustmentsTable {
  id: Generated<string>;
  company_id: string;
  employee_id: string;
  leave_type_id: string;
  days: Numeric;
  kind: 'opening' | 'adjustment' | 'carry_forward_expiry' | 'encashment';
  effective_date: string;
  reason: string;
  payroll_run_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

export interface OvertimeRequestsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  employee_id: string;
  work_date: string;
  hours: Numeric;
  kind: Generated<'normal' | 'night' | 'rest_day'>;
  reason: string | null;
  project_id: string | null;
  status: Generated<HrRequestStatus>;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  payroll_run_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type ExpenseClaimStatus =
  'draft' | 'pending_approval' | 'approved' | 'rejected' | 'posted' | 'paid' | 'cancelled';
export type ExpenseCategory =
  | 'travel'
  | 'accommodation'
  | 'meals'
  | 'fuel'
  | 'telecom'
  | 'office'
  | 'training'
  | 'visa_fees'
  | 'site_expenses'
  | 'other';

export interface ExpenseClaimsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  employee_id: string;
  claim_date: DateCol;
  title: string;
  status: Generated<ExpenseClaimStatus>;
  total: NumericDefault;
  vat_total: NumericDefault;
  pay_via: Generated<'payroll' | 'finance'>;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  journal_id: string | null;
  payroll_run_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ExpenseClaimLinesTable {
  id: Generated<string>;
  claim_id: string;
  line_no: number;
  expense_date: string;
  category: ExpenseCategory;
  description: string;
  amount: Numeric;
  vat_amount: NumericDefault;
  account_id: string | null;
  project_id: string | null;
  receipt_document_id: string | null;
}

export type PayrollAdjustmentCode =
  | 'bonus'
  | 'commission'
  | 'arrears'
  | 'allowance'
  | 'notice_pay'
  | 'advance_recovery'
  | 'loan_recovery'
  | 'fine'
  | 'other';

export interface PayrollAdjustmentsTable {
  id: Generated<string>;
  company_id: string;
  employee_id: string;
  period_year: number;
  period_month: number;
  kind: 'earning' | 'deduction';
  code: PayrollAdjustmentCode;
  description: string;
  amount: Numeric;
  payroll_run_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

export type PayrollStatus =
  'draft' | 'pending_approval' | 'approved' | 'posted' | 'paid' | 'cancelled';

export interface PayrollException {
  code: string;
  employee_id?: string;
  employee_no?: string;
  message: string;
}

export interface PayrollRunsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  period_year: number;
  period_month: number;
  period_start: string;
  period_end: string;
  status: Generated<PayrollStatus>;
  employee_count: Generated<number>;
  gross_total: NumericDefault;
  deductions_total: NumericDefault;
  net_total: NumericDefault;
  gratuity_accrual: NumericDefault;
  leave_accrual: NumericDefault;
  calculated_at: TimestampNullable;
  provider_imported_at: TimestampNullable;
  exceptions: Json<PayrollException[]>;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  journal_id: string | null;
  payment_journal_id: string | null;
  payment_date: DateNullable;
  sif_document_id: string | null;
  posted_at: TimestampNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PayrollLinesTable {
  id: Generated<string>;
  run_id: string;
  employee_id: string;
  days_in_period: number;
  days_paid: Numeric;
  unpaid_days: NumericDefault;
  leave_days: NumericDefault;
  basic: NumericDefault;
  housing: NumericDefault;
  transport: NumericDefault;
  other_allowance: NumericDefault;
  overtime_hours: NumericDefault;
  overtime_amount: NumericDefault;
  other_earnings: NumericDefault;
  reimbursements: NumericDefault;
  gratuity_paid: NumericDefault;
  leave_encashment: NumericDefault;
  leave_deduction: NumericDefault;
  other_deductions: NumericDefault;
  advance_recovery: NumericDefault;
  gross: NumericDefault;
  total_deductions: NumericDefault;
  net: NumericDefault;
  fixed_component: NumericDefault;
  variable_component: NumericDefault;
  gratuity_liability: NumericDefault;
  leave_balance_days: NumericDefault;
  leave_liability: NumericDefault;
  provider_gross: NumericNullable;
  provider_net: NumericNullable;
  variance: NumericNullable;
  variance_note: string | null;
  payment_method: string;
  iban: string | null;
  wps_routing_code: string | null;
  mol_person_id: string | null;
  is_final_settlement: Generated<boolean>;
  details: Json<Record<string, unknown>>;
}

export interface TrainingRecordsTable {
  id: Generated<string>;
  company_id: string;
  employee_id: string;
  course: string;
  provider: string | null;
  start_date: string;
  end_date: DateNullable;
  hours: NumericNullable;
  result: string | null;
  expiry_date: DateNullable;
  cost: NumericNullable;
  certificate_document_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

// ---------------------------------------------------------------------------
// Phase 5: maintenance
// ---------------------------------------------------------------------------

export type EquipmentStatus = 'active' | 'down' | 'out_of_calibration' | 'retired';
export type Priority = 'low' | 'normal' | 'high' | 'urgent';
export type WorkOrderKind = 'preventive' | 'corrective' | 'calibration' | 'inspection';
export type WorkOrderStatus =
  'open' | 'in_progress' | 'on_hold' | 'completed' | 'closed' | 'cancelled';

export interface ChecklistItem {
  item: string;
  done?: boolean;
  note?: string | null;
}

export interface EquipmentTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  category: 'machine' | 'tool' | 'instrument' | 'vehicle' | 'facility' | 'it' | 'other';
  site_id: string | null;
  location: string | null;
  fixed_asset_id: string | null;
  manufacturer: string | null;
  model: string | null;
  serial_no: string | null;
  criticality: Generated<'A' | 'B' | 'C'>;
  status: Generated<EquipmentStatus>;
  requires_calibration: Generated<boolean>;
  calibration_due: DateNullable;
  last_calibrated: DateNullable;
  meter_unit: string | null;
  meter_reading: NumericNullable;
  commissioned_on: DateNullable;
  mes_resource_id: string | null;
  notes: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface MaintenancePlansTable {
  id: Generated<string>;
  company_id: string;
  equipment_id: string;
  title: string;
  kind: 'preventive' | 'calibration' | 'inspection';
  interval_days: number | null;
  interval_meter: NumericNullable;
  schedule_basis: Generated<'fixed' | 'floating'>;
  next_due: DateNullable;
  next_due_meter: NumericNullable;
  lead_days: Generated<number>;
  checklist: Json<string[]>;
  assigned_to: string | null;
  estimated_hours: NumericNullable;
  tolerance: string | null;
  reference_standard: string | null;
  external_provider: string | null;
  last_done: DateNullable;
  is_active: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface MaintenanceRequestsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  equipment_id: string;
  description: string;
  priority: Generated<Priority>;
  machine_down: Generated<boolean>;
  status: Generated<'open' | 'converted' | 'rejected'>;
  work_order_id: string | null;
  reject_reason: string | null;
  reported_by: string | null;
  created_at: Timestamp;
}

export interface WorkOrdersTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  equipment_id: string;
  plan_id: string | null;
  request_id: string | null;
  kind: WorkOrderKind;
  priority: Generated<Priority>;
  status: Generated<WorkOrderStatus>;
  title: string;
  description: string | null;
  assigned_to: string | null;
  due_date: DateNullable;
  started_at: TimestampNullable;
  completed_at: TimestampNullable;
  downtime_start: TimestampNullable;
  downtime_end: TimestampNullable;
  downtime_hours: NumericDefault;
  failure_code: string | null;
  cause: string | null;
  remedy: string | null;
  checklist: Json<ChecklistItem[]>;
  completion_notes: string | null;
  meter_reading: NumericNullable;
  labour_hours: NumericDefault;
  labour_cost: NumericDefault;
  parts_cost: NumericDefault;
  closed_by: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkOrderLabourTable {
  id: Generated<string>;
  work_order_id: string;
  user_id: string | null;
  work_date: string;
  hours: Numeric;
  rate: NumericDefault;
  cost: NumericDefault;
  notes: string | null;
  created_at: Timestamp;
}

export interface PartsConsumptionTable {
  id: Generated<string>;
  company_id: string;
  source_type: 'work_order' | 'service_ticket' | 'rma';
  source_id: string;
  product_id: string;
  location_id: string;
  lot_id: string | null;
  serial_id: string | null;
  quantity: Numeric;
  unit_cost: Numeric;
  value: Numeric;
  chargeable: Generated<boolean>;
  stock_move_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

export interface CalibrationRecordsTable {
  id: Generated<string>;
  company_id: string;
  equipment_id: string;
  work_order_id: string | null;
  calibrated_on: string;
  valid_until: DateNullable;
  result: 'pass' | 'adjusted' | 'fail';
  certificate_no: string | null;
  performed_by: string | null;
  reference_standard: string | null;
  as_found: string | null;
  as_left: string | null;
  document_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

// ---------------------------------------------------------------------------
// Phase 5: service
// ---------------------------------------------------------------------------

export type TicketPriority = 'P1' | 'P2' | 'P3' | 'P4';
export type SlaTargets = Partial<Record<TicketPriority, { response: number; resolution: number }>>;
export type Coverage = 'warranty' | 'extended_warranty' | 'chargeable' | 'goodwill';
export type TicketStatus =
  | 'new'
  | 'assigned'
  | 'in_progress'
  | 'waiting_customer'
  | 'waiting_parts'
  | 'resolved'
  | 'closed'
  | 'cancelled';
export type RmaStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'received'
  | 'in_repair'
  | 'completed'
  | 'closed'
  | 'cancelled';

export interface ServiceSlasTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  targets: Json<SlaTargets>;
  working_days_only: Generated<boolean>;
  is_active: Generated<boolean>;
}

export interface WarrantyPoliciesTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  name: string;
  months: number;
  covers_parts: Generated<boolean>;
  covers_labour: Generated<boolean>;
  covers_onsite: Generated<boolean>;
  sla_id: string | null;
  is_default: Generated<boolean>;
  is_active: Generated<boolean>;
}

export interface InstalledAssetsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  customer_id: string;
  product_id: string;
  serial_id: string | null;
  serial_no: string | null;
  quantity: NumericDefault;
  sales_order_id: string | null;
  project_id: string | null;
  site_name: string | null;
  site_address: string | null;
  installed_on: DateNullable;
  warranty_policy_id: string | null;
  warranty_start: DateNullable;
  warranty_end: DateNullable;
  extended_warranty_end: DateNullable;
  sla_id: string | null;
  status: Generated<'active' | 'under_repair' | 'replaced' | 'decommissioned'>;
  replaced_by_id: string | null;
  notes: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ServiceTicketsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  customer_id: string;
  installed_asset_id: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  contact_email: string | null;
  channel: Generated<'phone' | 'email' | 'portal' | 'site' | 'whatsapp' | 'other'>;
  category: Generated<
    'fault' | 'installation' | 'maintenance' | 'training' | 'inquiry' | 'complaint'
  >;
  priority: Generated<TicketPriority>;
  subject: string;
  description: string | null;
  status: Generated<TicketStatus>;
  coverage: Coverage;
  sla_id: string | null;
  response_due: TimestampNullable;
  resolution_due: TimestampNullable;
  first_response_at: TimestampNullable;
  resolved_at: TimestampNullable;
  closed_at: TimestampNullable;
  response_breached: Generated<boolean>;
  resolution_breached: Generated<boolean>;
  assigned_to: string | null;
  resolution: string | null;
  root_cause: string | null;
  invoice_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ServiceTicketNotesTable {
  id: Generated<string>;
  ticket_id: string;
  author_id: string | null;
  body: string;
  customer_visible: Generated<boolean>;
  created_at: Timestamp;
}

export interface ServiceVisitsTable {
  id: Generated<string>;
  company_id: string;
  ticket_id: string;
  engineer_id: string | null;
  scheduled_start: Date | string;
  scheduled_end: TimestampNullable;
  check_in: TimestampNullable;
  check_out: TimestampNullable;
  labour_hours: NumericDefault;
  work_done: string | null;
  customer_signoff: string | null;
  status: Generated<'scheduled' | 'completed' | 'cancelled'>;
  created_at: Timestamp;
}

export interface RmasTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  ticket_id: string | null;
  customer_id: string;
  installed_asset_id: string | null;
  product_id: string;
  serial_no: string | null;
  quantity: NumericDefault;
  reason: string;
  coverage: Coverage;
  resolution: 'repair' | 'replace' | 'credit' | 'reject';
  estimated_value: NumericDefault;
  status: Generated<RmaStatus>;
  outcome:
    | 'repaired'
    | 'replaced'
    | 'credited'
    | 'no_fault_found'
    | 'beyond_repair'
    | 'returned_unrepaired'
    | null;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  received_on: DateNullable;
  received_condition: string | null;
  custody_location: string | null;
  supplier_id: string | null;
  supplier_rma_ref: string | null;
  replacement_serial_id: string | null;
  replacement_asset_id: string | null;
  credit_note_id: string | null;
  shipped_back_on: DateNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface RepairRecordsTable {
  id: Generated<string>;
  company_id: string;
  rma_id: string;
  technician_id: string | null;
  diagnosis: string;
  work_performed: string | null;
  labour_hours: NumericDefault;
  result: 'repaired' | 'no_fault_found' | 'beyond_repair';
  test_passed: boolean | null;
  completed_on: string;
  created_at: Timestamp;
}

// ---------------------------------------------------------------------------
// Phase 5: governance
// ---------------------------------------------------------------------------

export interface SodRulesTable {
  id: Generated<string>;
  code: string;
  name: string;
  risk: string;
  permissions_a: string[];
  permissions_b: string[];
  severity: Generated<'block' | 'warn'>;
  is_active: Generated<boolean>;
  updated_by: string | null;
  updated_at: Timestamp;
}

export interface SodExceptionsTable {
  id: Generated<string>;
  company_id: string;
  user_id: string;
  rule_id: string;
  reason: string;
  compensating_control: string;
  expires_on: string;
  approved_by: string;
  revoked_at: TimestampNullable;
  revoked_by: string | null;
  created_at: Timestamp;
}

export interface AccessReviewsTable {
  id: Generated<string>;
  company_id: string;
  title: string;
  status: Generated<'open' | 'completed' | 'cancelled'>;
  due_date: string;
  created_by: string;
  created_at: Timestamp;
  completed_by: string | null;
  completed_at: TimestampNullable;
}

export interface AccessReviewItemsTable {
  id: Generated<string>;
  review_id: string;
  user_id: string;
  assignment_id: string;
  role_id: string;
  role_scope: 'company' | 'group';
  reviewer_id: string | null;
  decision: Generated<'pending' | 'keep' | 'revoke'>;
  comment: string | null;
  decided_by: string | null;
  decided_at: TimestampNullable;
  applied_at: TimestampNullable;
}

export interface ScheduledJobRunsTable {
  id: Generated<string>;
  job: string;
  company_id: string | null;
  started_at: Timestamp;
  finished_at: TimestampNullable;
  status: Generated<'running' | 'succeeded' | 'failed'>;
  result: Json<Record<string, unknown>>;
  triggered_by: string | null;
}

// ---------------------------------------------------------------------------
// Data migration (0007)
// ---------------------------------------------------------------------------
export type ImportRecordType =
  | 'customer'
  | 'supplier'
  | 'quotation'
  | 'customer_po'
  | 'customer_invoice'
  | 'supplier_po'
  | 'costing_sheet';
export type ImportRecordStatus = 'pending' | 'approved' | 'rejected' | 'loaded' | 'failed';
export type LegacyDocumentType =
  'quotation' | 'customer_po' | 'customer_invoice' | 'supplier_po' | 'costing_sheet';

export interface FxRatesTable {
  id: Generated<string>;
  company_id: string;
  currency: string;
  rate_date: ColumnType<string, string, string>;
  rate: ColumnType<string, string, string>;
  source: Generated<string>;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

export interface CreditReleasesTable {
  id: Generated<string>;
  company_id: string;
  customer_id: string;
  max_amount: ColumnType<string, string, string>;
  reason: string;
  expires_at: Timestamp;
  released_by: string;
  released_at: Generated<Timestamp>;
  used_by_order: string | null;
  used_at: TimestampNullable;
  revoked_at: TimestampNullable;
  /** Released by the Operations Director for a customer with overdue invoices (SO-2). */
  covers_overdue: Generated<boolean>;
}

export interface SavedViewsTable {
  id: Generated<string>;
  company_id: string;
  list_key: string;
  name: string;
  state: Json<Record<string, unknown>>;
  shared: Generated<boolean>;
  owner_id: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkbooksTable {
  id: Generated<string>;
  company_id: string;
  entity_type: 'quotation' | 'opportunity' | 'project' | 'customer';
  entity_id: string;
  title: string;
  data: Json<WorkbookData>;
  version: Generated<number>;
  created_by: string;
  updated_by: string;
  created_at: Timestamp;
  updated_at: Timestamp;
  deleted_at: TimestampNullable;
}
export interface WorkbookData {
  cells: Record<string, string>;
  cols?: number;
  rows?: number;
  widths?: Record<string, number>;
  /** Cells shown in bold (headers, totals). */
  bold?: string[];
}

export type OutboundDocumentType =
  | 'quotation'
  | 'sales_order'
  | 'goods_issue'
  | 'customer_invoice'
  | 'purchase_order'
  | 'customer_statement';

export interface OutboundEmailsTable {
  id: Generated<string>;
  company_id: string;
  document_type: OutboundDocumentType;
  document_id: string;
  document_number: string | null;
  to_addresses: string[];
  cc_addresses: ColumnType<string[], string[] | undefined, string[]>;
  subject: string;
  body: string;
  attachment_name: string;
  attachment_document_id: string | null;
  status: 'sent' | 'failed';
  error: string | null;
  sent_by: string;
  sent_at: Timestamp;
}

export interface RecordCommentsTable {
  id: Generated<string>;
  company_id: string;
  entity_type: string;
  entity_id: string;
  author_id: string;
  body: string;
  mentions: ColumnType<string[], string[] | undefined, string[]>;
  created_at: Timestamp;
  deleted_at: TimestampNullable;
}

export interface RequirementsTable {
  id: Generated<string>;
  company_id: string;
  /** Opportunities are history (migration 0036); new records belong to a deal. */
  opportunity_id: string | null;
  tender_id: string | null;
  data: Json<Record<string, unknown>>;
  status: Generated<'draft' | 'confirmed'>;
  source: Generated<'person' | 'assistant'>;
  version: Generated<number>;
  confirmed_by: string | null;
  confirmed_at: TimestampNullable;
  updated_by: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ProposalTemplatesTable {
  id: Generated<string>;
  company_id: string;
  kind: 'technical' | 'commercial';
  name: string;
  body: string;
  is_active: Generated<boolean>;
  updated_by: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ImportBatchesTable {
  id: Generated<string>;
  company_id: string;
  name: string;
  source: string;
  extractor: string | null;
  status: Generated<'staged' | 'loaded' | 'discarded'>;
  created_by: string | null;
  created_at: Timestamp;
  loaded_by: string | null;
  loaded_at: TimestampNullable;
}

export interface ImportRecordsTable {
  id: Generated<string>;
  batch_id: string;
  company_id: string;
  record_type: ImportRecordType;
  reference: string | null;
  data: Json<Record<string, unknown>>;
  source_path: string;
  source_locator: string | null;
  confidence: NumericNullable;
  flags: Json<string[]>;
  status: Generated<ImportRecordStatus>;
  review_note: string | null;
  reviewed_by: string | null;
  reviewed_at: TimestampNullable;
  target_type: string | null;
  target_id: string | null;
  load_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface LegacyDocumentsTable {
  id: Generated<string>;
  company_id: string;
  document_type: LegacyDocumentType;
  number: string;
  document_date: DateNullable;
  customer_id: string | null;
  supplier_id: string | null;
  party_name: string | null;
  project_ref: string | null;
  currency: Generated<string>;
  net_amount: NumericNullable;
  vat_amount: NumericNullable;
  total_amount: NumericNullable;
  data: Json<Record<string, unknown>>;
  source_path: string;
  import_record_id: string | null;
  created_by: string | null;
  revision: Generated<number>;
  created_at: Timestamp;
}

export interface TendersTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  title: string;
  end_client: string | null;
  project_ref: string | null;
  deadline: string | null;
  status: Generated<'open' | 'won' | 'lost' | 'cancelled'>;
  winner_bid_id: string | null;
  close_reason: string | null;
  needs_review: Generated<boolean>;
  probability: Generated<number>;
  master_sheet_path: string | null;
  review_note: string | null;
  notes: string | null;
  closed_at: TimestampNullable;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  /** The deal ID (never restarts; continues the quotation counter). */
  deal_no: string;
  sales_stage: Generated<DealStage>;
  deal_type: Generated<'project' | 'rental'>;
  lost_reason_code: LostReasonCode | null;
  last_activity_at: Timestamp;
  expiry_extended_to: DateNullable;
  expiry_extension_reason: string | null;
  expiry_warned_at: TimestampNullable;
  /** Gate G1 (migration 0036): the Sales Manager's bid/no-bid, with the reason. */
  bid_decision: 'bid' | 'no_bid' | null;
  bid_decision_reason: string | null;
  bid_decided_by: string | null;
  bid_decided_at: TimestampNullable;
  /** The deal's OneDrive folder, once the ERP found or made it (migration 0040). */
  folder_item_id: string | null;
  folder_path: string | null;
}

export type DealStage = 'new' | 'presales' | 'quoted' | 'negotiation' | 'on_hold';
export type LostReasonCode =
  'price' | 'spec' | 'timing' | 'integrator_lost' | 'no_decision' | 'expired' | 'no_bid' | 'other';

export interface LegacyReceiptsTable {
  id: Generated<string>;
  company_id: string;
  invoice_numbers: Generated<string[]>;
  po_number: string | null;
  project_ref: string | null;
  amount: string;
  currency: Generated<string>;
  received_on: DateNullable;
  as_of: DateNullable;
  source_path: string | null;
  note: string | null;
  voided: Generated<boolean>;
  created_by: string | null;
  created_at: Timestamp;
}

export interface OnedriveSourcesTable {
  id: Generated<string>;
  company_id: string;
  folder_url: string;
  drive_id: string;
  root_item_id: string;
  name: string;
  web_url: string | null;
  delta_link: string | null;
  status: Generated<'indexing' | 'live' | 'error' | 'paused'>;
  last_sync_at: TimestampNullable;
  last_change_at: TimestampNullable;
  last_error: string | null;
  subscription_id: string | null;
  subscription_expires: TimestampNullable;
  client_state: Generated<string>;
  created_by: string | null;
  created_at: Timestamp;
  /** Where deal folders live, relative to the connected folder (migration 0040). */
  deals_folder: Generated<string>;
}

/** A file the ERP writes to OneDrive in the background (migration 0040, QUO-1/DOC-1). */
export interface OnedriveWritesTable {
  id: Generated<string>;
  company_id: string;
  kind: 'deal_folder' | 'costing_sheet' | 'quote_pdf';
  tender_id: string | null;
  quotation_id: string | null;
  status: Generated<'pending' | 'done'>;
  attempts: Generated<number>;
  requests: Generated<number>;
  next_attempt_at: Timestamp;
  last_error: string | null;
  path: string | null;
  web_url: string | null;
  requested_by: string | null;
  created_at: Timestamp;
  done_at: TimestampNullable;
}

/** The ERP's copy of a quote's costing sheet in the deal's OneDrive folder. */
export interface QuoteSheetsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  quotation_id: string;
  revision: number;
  item_id: string;
  path: string;
  web_url: string | null;
  /** The file's content tag as the ERP last saw it (its own write or an Excel save it read). */
  ctag: string | null;
  /** The content tag of the ERP's own last write. */
  written_ctag: string | null;
  content_hash: string;
  written_at: Timestamp;
}

/** A costing sheet saved in Excel, waiting for a person to import or dismiss it. */
export interface QuoteSheetEditsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  source: 'erp_copy' | 'workbook';
  legacy_document_id: string | null;
  data: JsonNullable<Record<string, unknown>>;
  path: string | null;
  saved_at: TimestampNullable;
  found_at: Timestamp;
  status: Generated<'pending' | 'imported' | 'dismissed' | 'superseded'>;
  quotation_id: string | null;
  decided_by: string | null;
  decided_at: TimestampNullable;
  note: string | null;
}

export interface OnedriveItemsTable {
  source_id: string;
  item_id: string;
  parent_id: string | null;
  is_folder: Generated<boolean>;
  path: string;
  size: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  modified_at: TimestampNullable;
  ctag: string | null;
  web_url: string | null;
  synced_ctag: string | null;
}

export interface MigrationPromotionsTable {
  id: Generated<string>;
  company_id: string;
  source_type: 'tender' | 'tender_bid' | 'legacy_document' | 'legacy_receipt' | 'cutover';
  source_id: string;
  target_type:
    | 'opportunity'
    | 'quotation'
    | 'sales_order'
    | 'project'
    | 'customer_invoice'
    | 'payment'
    | 'journal'
    | 'purchase_order';
  target_id: string;
  created_by: string | null;
  created_at: Timestamp;
}

export interface TenderBidsTable {
  id: Generated<string>;
  company_id: string;
  tender_id: string;
  customer_id: string | null;
  integrator_name: string;
  quote_number: string | null;
  legacy_quote_number: string | null;
  opportunity_id: string | null;
  value: NumericNullable;
  currency: Generated<string>;
  bid_date: string | null;
  source_path: string | null;
  option_label: string | null;
  kind: Generated<'bid' | 'budgetary'>;
  is_likely: Generated<boolean>;
  details: Json<Record<string, unknown>>;
  outcome: Generated<'open' | 'won' | 'lost' | 'not_chosen'>;
  outcome_reason: string | null;
  created_by: string | null;
  created_at: Timestamp;
}

// ---------------------------------------------------------------------------
// Quality (ISO 9001), migration 0026
// ---------------------------------------------------------------------------

export interface SupplierCriterion {
  code: string;
  label: string;
  weight: number;
}

export interface QualitySettingsTable {
  company_id: string;
  doc_review_months: Generated<number>;
  doc_review_warn_days: Generated<number>;
  doc_type_prefixes: Json<Record<string, string>>;
  capa_required_severities: ColumnType<string[], string[] | undefined, string[]>;
  capa_due_days: Generated<number>;
  capa_effectiveness_days: Generated<number>;
  auto_ncr_on_rejection: Generated<boolean>;
  supplier_criteria: Json<SupplierCriterion[]>;
  supplier_approved_min: NumericDefault;
  supplier_conditional_min: NumericDefault;
  supplier_review_months: Generated<number>;
  po_disapproved_supplier: Generated<'block' | 'warn'>;
  cert_warn_days: ColumnType<number[], number[] | undefined, number[]>;
  surveillance_warn_days: Generated<number>;
  audit_warn_days: Generated<number>;
  updated_by: string | null;
  updated_at: Timestamp;
}

export type QmsDocType =
  | 'manual'
  | 'policy'
  | 'procedure'
  | 'work_instruction'
  | 'form'
  | 'specification'
  | 'plan'
  | 'external';

export interface QmsDocumentsTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  title: string;
  doc_type: QmsDocType;
  process_area: string | null;
  iso_clauses: ColumnType<string[], string[] | undefined, string[]>;
  owner_id: string | null;
  review_months: number | null;
  status: Generated<'draft' | 'effective' | 'obsolete'>;
  current_revision: string | null;
  effective_from: DateNullable;
  next_review: DateNullable;
  obsolete_reason: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type QmsRevisionStatus =
  'draft' | 'in_review' | 'rejected' | 'effective' | 'superseded' | 'withdrawn';

export interface QmsDocumentRevisionsTable {
  id: Generated<string>;
  company_id: string;
  qms_document_id: string;
  revision: string;
  change_summary: string;
  status: Generated<QmsRevisionStatus>;
  prepared_by: string | null;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  approved_at: TimestampNullable;
  effective_from: DateNullable;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type NcrSource =
  | 'incoming'
  | 'in_process'
  | 'final_inspection'
  | 'site'
  | 'customer_complaint'
  | 'supplier'
  | 'internal_audit'
  | 'other';
export type NcrStatus = 'open' | 'investigating' | 'dispositioned' | 'closed' | 'cancelled';
export type NcrDisposition =
  'use_as_is' | 'rework' | 'repair' | 'scrap' | 'return_to_supplier' | 'regrade';

export interface NcrsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  title: string;
  description: string | null;
  source: NcrSource;
  severity: Generated<'minor' | 'major' | 'critical'>;
  detected_on: string;
  detected_by: string | null;
  tender_id: string | null;
  project_id: string | null;
  product_id: string | null;
  serial_no: string | null;
  supplier_id: string | null;
  purchase_order_id: string | null;
  goods_receipt_id: string | null;
  customer_id: string | null;
  quantity: NumericNullable;
  containment: string | null;
  root_cause: string | null;
  disposition: NcrDisposition | null;
  disposition_notes: string | null;
  cost_aed: NumericDefault;
  capa_required: Generated<boolean>;
  status: Generated<NcrStatus>;
  closed_by: string | null;
  closed_at: TimestampNullable;
  closure_notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type CapaStatus = 'open' | 'in_progress' | 'verification' | 'closed' | 'cancelled';

export interface CapasTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  kind: Generated<'corrective' | 'preventive'>;
  title: string;
  problem: string;
  ncr_id: string | null;
  audit_id: string | null;
  root_cause: string | null;
  root_cause_method: 'five_whys' | 'fishbone' | 'eight_d' | 'other' | null;
  owner_id: string;
  due_date: string;
  status: Generated<CapaStatus>;
  effectiveness_due: DateNullable;
  effectiveness_result: 'effective' | 'not_effective' | null;
  verification_notes: string | null;
  verified_by: string | null;
  verified_at: TimestampNullable;
  cancel_reason: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CapaActionsTable {
  id: Generated<string>;
  capa_id: string;
  line_no: number;
  description: string;
  owner_id: string | null;
  due_date: DateNullable;
  done_at: TimestampNullable;
  done_by: string | null;
  notes: string | null;
}

export type QualityAuditKind =
  'internal' | 'certification' | 'surveillance' | 'recertification' | 'supplier' | 'customer';
export type QualityAuditStatus = 'planned' | 'in_progress' | 'completed' | 'closed' | 'cancelled';

export interface QualityAuditsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  kind: QualityAuditKind;
  standard: Generated<string>;
  title: string;
  scope: string | null;
  process_area: string | null;
  iso_clauses: ColumnType<string[], string[] | undefined, string[]>;
  planned_date: string;
  lead_auditor_id: string | null;
  external_auditor: string | null;
  auditee_id: string | null;
  certificate_id: string | null;
  supplier_id: string | null;
  status: Generated<QualityAuditStatus>;
  conducted_on: DateNullable;
  summary: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export type FindingKind = 'major_nc' | 'minor_nc' | 'observation' | 'opportunity';

export interface AuditFindingsTable {
  id: Generated<string>;
  audit_id: string;
  line_no: number;
  kind: FindingKind;
  clause: string | null;
  description: string;
  evidence: string | null;
  capa_id: string | null;
  status: Generated<'open' | 'closed'>;
  closed_at: TimestampNullable;
  created_at: Timestamp;
}

export type SupplierQualityStatus = 'not_evaluated' | 'approved' | 'conditional' | 'disapproved';

export interface SupplierEvaluationsTable {
  id: Generated<string>;
  company_id: string;
  number: string;
  supplier_id: string;
  kind: Generated<'initial' | 'periodic' | 'triggered'>;
  period_from: DateNullable;
  period_to: DateNullable;
  scores: Json<(SupplierCriterion & { score: number })[]>;
  metrics: Json<Record<string, unknown>>;
  total_score: Numeric;
  result: 'approved' | 'conditional' | 'disapproved';
  override_reason: string | null;
  notes: string | null;
  next_review: DateNullable;
  evaluated_by: string;
  evaluated_on: string;
  created_at: Timestamp;
}

export type CertificateKind = 'management_system' | 'product' | 'icv' | 'other';

export interface CertificatesTable {
  id: Generated<string>;
  company_id: string;
  code: string;
  kind: CertificateKind;
  standard: string;
  title: string;
  certificate_no: string | null;
  issuer: string | null;
  scope: string | null;
  product_id: string | null;
  product_family: string | null;
  score: NumericNullable;
  issued_on: DateNullable;
  expires_on: DateNullable;
  surveillance_months: number | null;
  next_surveillance: DateNullable;
  owner_id: string | null;
  status: Generated<'active' | 'suspended' | 'withdrawn' | 'superseded'>;
  status_reason: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface QualityRemindersTable {
  company_id: string;
  entity_type: string;
  entity_id: string;
  reminder_key: string;
  sent_at: Timestamp;
}

export interface DB {
  companies: CompaniesTable;
  sites: SitesTable;
  departments: DepartmentsTable;
  document_sequences: DocumentSequencesTable;
  users: UsersTable;
  permissions: PermissionsTable;
  roles: RolesTable;
  role_permissions: RolePermissionsTable;
  user_roles: UserRolesTable;
  audit_log: AuditLogTable;
  approval_policies: ApprovalPoliciesTable;
  approval_policy_steps: ApprovalPolicyStepsTable;
  approval_requests: ApprovalRequestsTable;
  approval_request_steps: ApprovalRequestStepsTable;
  approval_delegations: ApprovalDelegationsTable;
  notifications: NotificationsTable;
  notification_deliveries: NotificationDeliveriesTable;
  documents: DocumentsTable;
  customers: CustomersTable;
  contacts: ContactsTable;
  opportunities: OpportunitiesTable;
  crm_activities: CrmActivitiesTable;
  products: ProductsTable;
  product_families: ProductFamiliesTable;
  product_categories: ProductCategoriesTable;
  boms: BomsTable;
  bom_lines: BomLinesTable;
  sales_settings: SalesSettingsTable;
  quotations: QuotationsTable;
  quotation_options: QuotationOptionsTable;
  quotation_sections: QuotationSectionsTable;
  quotation_lines: QuotationLinesTable;
  sales_orders: SalesOrdersTable;
  sales_order_lines: SalesOrderLinesTable;
  suppliers: SuppliersTable;
  supplier_items: SupplierItemsTable;
  warehouses: WarehousesTable;
  locations: LocationsTable;
  lots: LotsTable;
  serials: SerialsTable;
  serial_genealogy: SerialGenealogyTable;
  stock_moves: StockMovesTable;
  stock_balances: StockBalancesTable;
  stock_valuation: StockValuationTable;
  stock_reservations: StockReservationsTable;
  reorder_rules: ReorderRulesTable;
  purchase_requisitions: PurchaseRequisitionsTable;
  purchase_requisition_lines: PurchaseRequisitionLinesTable;
  rfqs: RfqsTable;
  rfq_lines: RfqLinesTable;
  rfq_suppliers: RfqSuppliersTable;
  rfq_quote_lines: RfqQuoteLinesTable;
  purchase_orders: PurchaseOrdersTable;
  purchase_order_lines: PurchaseOrderLinesTable;
  goods_receipts: GoodsReceiptsTable;
  goods_receipt_lines: GoodsReceiptLinesTable;
  stock_transfers: StockTransfersTable;
  goods_issues: GoodsIssuesTable;
  stock_adjustments: StockAdjustmentsTable;
  stock_adjustment_lines: StockAdjustmentLinesTable;
  count_sessions: CountSessionsTable;
  count_lines: CountLinesTable;
  domain_events: DomainEventsTable;
  'reporting.revenue_monthly': RevenueMonthlyView;
  'reporting.receivables_open': ReceivablesOpenView;
  'reporting.payables_open': PayablesOpenView;
  'reporting.pipeline_by_stage': PipelineByStageView;
  'reporting.order_backlog': OrderBacklogView;
  production_orders: ProductionOrdersTable;
  production_order_components: ProductionOrderComponentsTable;
  inventory_settings: InventorySettingsTable;
  procurement_settings: ProcurementSettingsTable;
  project_installations: ProjectInstallationsTable;
  project_snags: ProjectSnagsTable;
  variation_orders: VariationOrdersTable;
  variation_order_lines: VariationOrderLinesTable;
  customer_cheques: CustomerChequesTable;
  accounts: AccountsTable;
  account_mappings: AccountMappingsTable;
  finance_settings: FinanceSettingsTable;
  fiscal_periods: FiscalPeriodsTable;
  tax_codes: TaxCodesTable;
  projects: ProjectsTable;
  project_wbs: ProjectWbsTable;
  project_milestones: ProjectMilestonesTable;
  project_submittals: ProjectSubmittalsTable;
  journals: JournalsTable;
  journal_lines: JournalLinesTable;
  gl_entries: GlEntriesTable;
  customer_invoices: CustomerInvoicesTable;
  customer_invoice_lines: CustomerInvoiceLinesTable;
  vendor_bills: VendorBillsTable;
  vendor_bill_lines: VendorBillLinesTable;
  bank_accounts: BankAccountsTable;
  payments: PaymentsTable;
  payment_allocations: PaymentAllocationsTable;
  bank_statements: BankStatementsTable;
  bank_statement_lines: BankStatementLinesTable;
  bank_matches: BankMatchesTable;
  fixed_assets: FixedAssetsTable;
  depreciation_runs: DepreciationRunsTable;
  depreciation_lines: DepreciationLinesTable;
  vat_returns: VatReturnsTable;
  hr_settings: HrSettingsTable;
  hr_grades: HrGradesTable;
  public_holidays: PublicHolidaysTable;
  leave_types: LeaveTypesTable;
  employees: EmployeesTable;
  employee_salary_history: EmployeeSalaryHistoryTable;
  employee_documents: EmployeeDocumentsTable;
  attendance_records: AttendanceRecordsTable;
  leave_requests: LeaveRequestsTable;
  leave_adjustments: LeaveAdjustmentsTable;
  overtime_requests: OvertimeRequestsTable;
  expense_claims: ExpenseClaimsTable;
  expense_claim_lines: ExpenseClaimLinesTable;
  payroll_adjustments: PayrollAdjustmentsTable;
  payroll_runs: PayrollRunsTable;
  payroll_lines: PayrollLinesTable;
  training_records: TrainingRecordsTable;
  equipment: EquipmentTable;
  maintenance_plans: MaintenancePlansTable;
  maintenance_requests: MaintenanceRequestsTable;
  work_orders: WorkOrdersTable;
  work_order_labour: WorkOrderLabourTable;
  parts_consumption: PartsConsumptionTable;
  calibration_records: CalibrationRecordsTable;
  service_slas: ServiceSlasTable;
  warranty_policies: WarrantyPoliciesTable;
  installed_assets: InstalledAssetsTable;
  service_tickets: ServiceTicketsTable;
  service_ticket_notes: ServiceTicketNotesTable;
  service_visits: ServiceVisitsTable;
  rmas: RmasTable;
  repair_records: RepairRecordsTable;
  sod_rules: SodRulesTable;
  sod_exceptions: SodExceptionsTable;
  access_reviews: AccessReviewsTable;
  access_review_items: AccessReviewItemsTable;
  scheduled_job_runs: ScheduledJobRunsTable;
  import_batches: ImportBatchesTable;
  import_records: ImportRecordsTable;
  legacy_documents: LegacyDocumentsTable;
  saved_views: SavedViewsTable;
  fx_rates: FxRatesTable;
  credit_releases: CreditReleasesTable;
  workbooks: WorkbooksTable;
  record_comments: RecordCommentsTable;
  outbound_emails: OutboundEmailsTable;
  tenders: TendersTable;
  tender_bids: TenderBidsTable;
  legacy_receipts: LegacyReceiptsTable;
  migration_promotions: MigrationPromotionsTable;
  onedrive_sources: OnedriveSourcesTable;
  onedrive_items: OnedriveItemsTable;
  onedrive_writes: OnedriveWritesTable;
  quote_sheets: QuoteSheetsTable;
  quote_sheet_edits: QuoteSheetEditsTable;
  requirements: RequirementsTable;
  proposal_templates: ProposalTemplatesTable;
  quality_settings: QualitySettingsTable;
  qms_documents: QmsDocumentsTable;
  qms_document_revisions: QmsDocumentRevisionsTable;
  ncrs: NcrsTable;
  capas: CapasTable;
  capa_actions: CapaActionsTable;
  quality_audits: QualityAuditsTable;
  audit_findings: AuditFindingsTable;
  supplier_evaluations: SupplierEvaluationsTable;
  certificates: CertificatesTable;
  quality_reminders: QualityRemindersTable;
}

export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
export type UserUpdate = Updateable<UsersTable>;
export type Company = Selectable<CompaniesTable>;
export type ApprovalRequest = Selectable<ApprovalRequestsTable>;
export type ApprovalRequestStep = Selectable<ApprovalRequestStepsTable>;
export type ApprovalPolicyStep = Selectable<ApprovalPolicyStepsTable>;
export type DocumentRow = Selectable<DocumentsTable>;

export interface VariationOrdersTable {
  id: Generated<string>;
  company_id: string;
  project_id: string;
  number: string;
  title: string;
  description: string | null;
  price_change: Numeric;
  cost_change: NumericDefault;
  customer_reference: string | null;
  customer_document_id: string | null;
  status: Generated<'draft' | 'pending_approval' | 'approved' | 'rejected' | 'cancelled'>;
  approval_request_id: string | null;
  approval_round: Generated<number>;
  approved_at: TimestampNullable;
  milestone_id: string | null;
  wbs_id: string | null;
  /** PRJ-2: how much the approved variation moved the sales order's net total. */
  order_amount: NumericNullable;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** PRJ-2: the items a variation adds or takes away. */
export interface VariationOrderLinesTable {
  id: Generated<string>;
  variation_order_id: string;
  line_no: number;
  sales_order_line_id: string | null;
  product_id: string | null;
  model: string | null;
  description: string;
  uom: string;
  quantity_change: Numeric;
  unit_price: Numeric;
  unit_cost: Numeric;
  line_type: LineType | null;
  applied_sales_order_line_id: string | null;
}

export interface CustomerChequesTable {
  id: Generated<string>;
  company_id: string;
  customer_id: string;
  cheque_no: string;
  bank_name: string;
  cheque_date: string;
  amount: Numeric;
  currency: Generated<string>;
  invoice_ids: Generated<string[]>;
  status: Generated<'held' | 'deposited' | 'cleared' | 'bounced' | 'returned'>;
  payment_id: string | null;
  notes: string | null;
  received_by: string | null;
  received_at: Generated<Date>;
  status_at: TimestampNullable;
  status_by: string | null;
}
