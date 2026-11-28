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
}

export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
export type UserUpdate = Updateable<UsersTable>;
export type Company = Selectable<CompaniesTable>;
export type ApprovalRequest = Selectable<ApprovalRequestsTable>;
export type ApprovalRequestStep = Selectable<ApprovalRequestStepsTable>;
export type ApprovalPolicyStep = Selectable<ApprovalPolicyStepsTable>;
export type DocumentRow = Selectable<DocumentsTable>;
