-- Phase 1 foundation schema: organization, identity & access, audit,
-- approval engine, notifications, documents.
--
-- Conventions
--   * Primary keys are UUIDs so records can be referenced across systems
--     (MES, integrations) without exposing sequential numbers.
--   * Business-facing identifiers (company code, site code, document number)
--     are separate, human-readable, unique per company.
--   * Every table has created_at / updated_at in UTC (timestamptz).
--   * Company-scoped tables carry company_id.

-- ---------------------------------------------------------------------------
-- Organization
-- ---------------------------------------------------------------------------

CREATE TABLE companies (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                    text NOT NULL UNIQUE,
  legal_name              text NOT NULL,
  legal_name_ar           text,
  trade_license_no        text,
  vat_trn                 text,              -- UAE VAT Tax Registration Number (15 digits)
  corporate_tax_trn       text,              -- UAE Corporate Tax registration number
  base_currency           char(3) NOT NULL DEFAULT 'AED',
  country                 char(2) NOT NULL DEFAULT 'AE',
  timezone                text NOT NULL DEFAULT 'Asia/Dubai',
  fiscal_year_start_month smallint NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  default_vat_rate        numeric(5,2) NOT NULL DEFAULT 5.00,
  address                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active               boolean NOT NULL DEFAULT true,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT companies_vat_trn_format CHECK (vat_trn IS NULL OR vat_trn ~ '^[0-9]{15}$')
);

-- Sites are physical locations (head office, factory, warehouse, project site).
-- The site code is the stable identifier a future MES uses for a plant.
CREATE TABLE sites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  code        text NOT NULL,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'office'
              CHECK (kind IN ('office', 'factory', 'warehouse', 'project_site', 'other')),
  address     jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE departments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  code        text NOT NULL,
  name        text NOT NULL,
  parent_id   uuid REFERENCES departments(id),
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- Document numbering, e.g. QT-2026-000123. Allocation is a single atomic
-- UPDATE ... RETURNING, so numbers are gap-free per (company, type, year)
-- unless a transaction that allocated a number rolls back.
CREATE TABLE document_sequences (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  document_type  text NOT NULL,
  prefix         text NOT NULL,
  padding        smallint NOT NULL DEFAULT 6 CHECK (padding BETWEEN 1 AND 12),
  reset_yearly   boolean NOT NULL DEFAULT true,
  current_year   smallint,
  next_value     bigint NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, document_type)
);

-- ---------------------------------------------------------------------------
-- Identity & access
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL,
  display_name   text NOT NULL,
  external_id    text UNIQUE,     -- Entra ID object id (oid claim), linked on first sign-in
  employee_no    text,
  job_title      text,
  manager_id     uuid REFERENCES users(id),  -- line manager, used by approval steps
  department_id  uuid REFERENCES departments(id),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_not_own_manager CHECK (manager_id IS NULL OR manager_id <> id)
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email));

CREATE TABLE permissions (
  code         text PRIMARY KEY,
  description  text NOT NULL
);

CREATE TABLE roles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code         text NOT NULL UNIQUE,
  name         text NOT NULL,
  description  text,
  is_system    boolean NOT NULL DEFAULT false,  -- system roles cannot be deleted
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE role_permissions (
  role_id          uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_code  text NOT NULL REFERENCES permissions(code) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_code)
);

-- A role is granted to a user for one company, or for all companies when
-- company_id is NULL (group-level roles such as the CEO or system admin).
CREATE TABLE user_roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id     uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  company_id  uuid REFERENCES companies(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX user_roles_unique
  ON user_roles (user_id, role_id, coalesce(company_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- ---------------------------------------------------------------------------
-- Audit log (append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid,            -- NULL for system actions
  company_id   uuid,
  action       text NOT NULL,   -- e.g. 'user.created', 'approval.approved'
  entity_type  text NOT NULL,
  entity_id    text NOT NULL,
  before       jsonb,
  after        jsonb,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id   text,
  ip_address   text
);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id, occurred_at DESC);
CREATE INDEX audit_log_company_idx ON audit_log (company_id, occurred_at DESC);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_id, occurred_at DESC);

CREATE FUNCTION audit_log_block_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% is not allowed)', TG_OP;
END;
$$;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_block_changes();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_block_changes();

-- ---------------------------------------------------------------------------
-- Approval engine
-- ---------------------------------------------------------------------------

-- A policy is the approval chain for one document type in one company.
-- Policies are versioned: editing a policy creates a new version, and
-- requests in flight keep the steps they were created with.
CREATE TABLE approval_policies (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  document_type  text NOT NULL,
  name           text NOT NULL,
  version        integer NOT NULL DEFAULT 1,
  is_active      boolean NOT NULL DEFAULT true,
  -- Segregation of duties: the initiator may never approve their own request.
  -- When true, one person may also not approve more than one step.
  distinct_approvers boolean NOT NULL DEFAULT true,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, document_type, version)
);
CREATE UNIQUE INDEX approval_policies_one_active
  ON approval_policies (company_id, document_type) WHERE is_active;

-- Steps run in sequence order. A step with min_amount applies only when the
-- document amount is at or above it, which models the delegation of authority
-- (e.g. CEO approval only above AED 500,000).
CREATE TABLE approval_policy_steps (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id         uuid NOT NULL REFERENCES approval_policies(id) ON DELETE CASCADE,
  sequence          integer NOT NULL,
  name              text NOT NULL,
  approver_kind     text NOT NULL CHECK (approver_kind IN ('role', 'user', 'line_manager')),
  approver_role_id  uuid REFERENCES roles(id),
  approver_user_id  uuid REFERENCES users(id),
  min_amount        numeric(18,2),
  UNIQUE (policy_id, sequence),
  CONSTRAINT approval_policy_steps_target CHECK (
    (approver_kind = 'role' AND approver_role_id IS NOT NULL AND approver_user_id IS NULL) OR
    (approver_kind = 'user' AND approver_user_id IS NOT NULL AND approver_role_id IS NULL) OR
    (approver_kind = 'line_manager' AND approver_role_id IS NULL AND approver_user_id IS NULL)
  )
);

-- One request per submitted document revision. The material_hash is a
-- SHA-256 of the fields that require re-approval when changed (price,
-- quantity, terms...). If the document's current hash differs from the hash
-- on its approved request, the approval no longer counts.
CREATE TABLE approval_requests (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  policy_id          uuid NOT NULL REFERENCES approval_policies(id),
  document_type      text NOT NULL,
  document_id        text NOT NULL,
  document_number    text,
  document_revision  integer NOT NULL CHECK (document_revision >= 1),
  material_hash      char(64) NOT NULL,
  material_snapshot  jsonb NOT NULL,
  amount             numeric(18,2),
  currency           char(3),
  title              text NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'approved', 'rejected', 'returned', 'cancelled', 'superseded')),
  initiator_id       uuid NOT NULL REFERENCES users(id),
  submitted_at       timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, document_type, document_id, document_revision)
);
CREATE INDEX approval_requests_document_idx ON approval_requests (company_id, document_type, document_id);
-- At most one open request per document at any time.
CREATE UNIQUE INDEX approval_requests_one_pending
  ON approval_requests (company_id, document_type, document_id) WHERE status = 'pending';

CREATE TABLE approval_request_steps (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id        uuid NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  sequence          integer NOT NULL,
  name              text NOT NULL,
  approver_kind     text NOT NULL,
  approver_role_id  uuid REFERENCES roles(id),
  approver_user_id  uuid REFERENCES users(id),  -- resolved user for 'user' and 'line_manager'
  status            text NOT NULL DEFAULT 'waiting'
                    CHECK (status IN ('waiting', 'pending', 'approved', 'rejected', 'returned', 'skipped')),
  acted_by          uuid REFERENCES users(id),
  acted_on_behalf_of uuid REFERENCES users(id), -- set when acted under a delegation
  acted_at          timestamptz,
  comment           text,
  UNIQUE (request_id, sequence)
);
CREATE INDEX approval_request_steps_pending_idx ON approval_request_steps (status) WHERE status = 'pending';

-- Temporary delegation of a user's approvals (e.g. during leave).
CREATE TABLE approval_delegations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  from_user_id  uuid NOT NULL REFERENCES users(id),
  to_user_id    uuid NOT NULL REFERENCES users(id),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  reason        text,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT approval_delegations_period CHECK (ends_at > starts_at),
  CONSTRAINT approval_delegations_not_self CHECK (from_user_id <> to_user_id)
);

-- ---------------------------------------------------------------------------
-- Notifications
-- ---------------------------------------------------------------------------

CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id  uuid REFERENCES companies(id),
  type        text NOT NULL,     -- e.g. 'approval.assigned'
  title       text NOT NULL,
  body        text,
  link        text,              -- relative link in the web app
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;

-- Outbox for external channels (email now, Teams later). A worker picks
-- pending rows, so sending never blocks or breaks the business transaction.
CREATE TABLE notification_deliveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id  uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel          text NOT NULL CHECK (channel IN ('email', 'teams')),
  recipient        text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts         integer NOT NULL DEFAULT 0,
  last_error       text,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_deliveries_due_idx
  ON notification_deliveries (next_attempt_at) WHERE status = 'pending';

-- ---------------------------------------------------------------------------
-- Documents (file attachments)
-- ---------------------------------------------------------------------------

-- A document is a file attached to any business record (entity_type/entity_id).
-- Uploading a file with the same document_key creates a new version; old
-- versions are kept. Files are stored in Blob Storage; the row holds the
-- metadata and the SHA-256 so tampering can be detected.
CREATE TABLE documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  entity_type   text NOT NULL,
  entity_id     text NOT NULL,
  document_key  uuid NOT NULL DEFAULT gen_random_uuid(), -- groups the versions of one document
  version       integer NOT NULL DEFAULT 1,
  category      text,          -- e.g. 'drawing', 'contract', 'invoice'
  file_name     text NOT NULL,
  content_type  text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
  sha256        char(64) NOT NULL,
  storage_key   text NOT NULL UNIQUE,
  uploaded_by   uuid NOT NULL REFERENCES users(id),
  archived_at   timestamptz,
  archived_by   uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_key, version)
);
CREATE INDEX documents_entity_idx ON documents (company_id, entity_type, entity_id);
