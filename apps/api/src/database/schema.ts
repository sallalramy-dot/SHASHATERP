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
}

export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
export type UserUpdate = Updateable<UsersTable>;
export type Company = Selectable<CompaniesTable>;
export type ApprovalRequest = Selectable<ApprovalRequestsTable>;
export type ApprovalRequestStep = Selectable<ApprovalRequestStepsTable>;
export type ApprovalPolicyStep = Selectable<ApprovalPolicyStepsTable>;
export type DocumentRow = Selectable<DocumentsTable>;
