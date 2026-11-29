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
  title: string;
  status: Generated<'pending' | 'approved' | 'rejected' | 'returned' | 'cancelled' | 'superseded'>;
  initiator_id: string;
  submitted_at: Timestamp;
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
  trade_license_no: string | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  billing_address: Json<Record<string, unknown>>;
  shipping_address: Json<Record<string, unknown>>;
  payment_terms: string | null;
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
  standard_cost: NumericNullable;
  cost_currency: Generated<string>;
  supplier_discount_pct: NumericDefault;
  lead_time_days: number | null;
  status: Generated<'active' | 'inactive'>;
  tracking: Generated<'none' | 'lot' | 'serial'>;
  requires_inspection: Generated<boolean>;
  barcode: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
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
  updated_by: string | null;
  updated_at: Timestamp;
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
  internal_notes: string | null;
  contact_email: string | null;
  salesperson_id: string | null;
  approval_amount: NumericNullable;
  approval_round: Generated<number>;
  approval_request_id: string | null;
  sent_at: TimestampNullable;
  sent_document_id: string | null;
  accepted_option_id: string | null;
  declined_reason: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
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
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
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
  notes: string | null;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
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
  'receipt' | 'inspection' | 'transfer' | 'issue' | 'adjustment' | 'supplier_return';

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

export type TaxKind =
  'standard' | 'zero' | 'exempt' | 'reverse_charge' | 'import' | 'out_of_scope';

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
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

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
}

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
  production_orders: ProductionOrdersTable;
  accounts: AccountsTable;
  account_mappings: AccountMappingsTable;
  finance_settings: FinanceSettingsTable;
  fiscal_periods: FiscalPeriodsTable;
  tax_codes: TaxCodesTable;
  projects: ProjectsTable;
  project_wbs: ProjectWbsTable;
  project_milestones: ProjectMilestonesTable;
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
}

export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
export type UserUpdate = Updateable<UsersTable>;
export type Company = Selectable<CompaniesTable>;
export type ApprovalRequest = Selectable<ApprovalRequestsTable>;
export type ApprovalRequestStep = Selectable<ApprovalRequestStepsTable>;
export type ApprovalPolicyStep = Selectable<ApprovalPolicyStepsTable>;
export type DocumentRow = Selectable<DocumentsTable>;
