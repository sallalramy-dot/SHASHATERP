-- Quality management (ISO 9001 first): controlled documents with revisions
-- and approval, nonconformance reports (NCR) and corrective / preventive
-- actions (CAPA), supplier evaluation, a certificates register (company
-- ISO certificates, product certificates such as CE / RoHS / UL, the ICV
-- certificate) with expiry and surveillance-audit reminders, and the audit
-- programme (internal, external, supplier audits) with findings.
--
-- Calibration stays in maintenance (equipment, calibration_records); the
-- quality overview reads it.
--
-- Numbering (docs/standards.md, internal documents PREFIX-YY-NNNN):
-- NCR-26-0001, CAPA-26-0001, SE-26-0001, AUD-26-0001. Certificates are a
-- master list that never restarts: CERT-0001. Controlled documents carry
-- their own code by type (QP-001, WI-001 …) and a revision letter.

-- ---------------------------------------------------------------------------
-- Settings (one row per company, editable under Quality → Settings)
-- ---------------------------------------------------------------------------

CREATE TABLE quality_settings (
  company_id                 uuid PRIMARY KEY REFERENCES companies(id),
  -- Controlled documents
  doc_review_months          integer NOT NULL DEFAULT 24 CHECK (doc_review_months BETWEEN 1 AND 120),
  doc_review_warn_days       integer NOT NULL DEFAULT 30 CHECK (doc_review_warn_days BETWEEN 0 AND 365),
  doc_type_prefixes          jsonb NOT NULL DEFAULT '{"manual":"QM","policy":"POL","procedure":"QP","work_instruction":"WI","form":"F","specification":"SPEC","plan":"PLN","external":"EXT"}'::jsonb,
  -- NCR / CAPA
  capa_required_severities   text[] NOT NULL DEFAULT '{major,critical}',
  capa_due_days              integer NOT NULL DEFAULT 30 CHECK (capa_due_days BETWEEN 1 AND 365),
  capa_effectiveness_days    integer NOT NULL DEFAULT 60 CHECK (capa_effectiveness_days BETWEEN 0 AND 365),
  auto_ncr_on_rejection      boolean NOT NULL DEFAULT true,
  -- Suppliers
  supplier_criteria          jsonb NOT NULL DEFAULT '[{"code":"quality","label":"Quality (rejects, NCRs)","weight":40},{"code":"delivery","label":"On-time delivery","weight":30},{"code":"price","label":"Price and terms","weight":15},{"code":"service","label":"Service and communication","weight":15}]'::jsonb,
  supplier_approved_min      numeric(5,2) NOT NULL DEFAULT 70 CHECK (supplier_approved_min BETWEEN 0 AND 100),
  supplier_conditional_min   numeric(5,2) NOT NULL DEFAULT 50 CHECK (supplier_conditional_min BETWEEN 0 AND 100),
  supplier_review_months     integer NOT NULL DEFAULT 12 CHECK (supplier_review_months BETWEEN 1 AND 60),
  -- 'block': a PO to a disapproved supplier is refused; 'warn': it is flagged only.
  po_disapproved_supplier    text NOT NULL DEFAULT 'block' CHECK (po_disapproved_supplier IN ('block', 'warn')),
  -- Certificates and audits
  cert_warn_days             integer[] NOT NULL DEFAULT '{90,60,30,7}',
  surveillance_warn_days     integer NOT NULL DEFAULT 60 CHECK (surveillance_warn_days BETWEEN 0 AND 365),
  audit_warn_days            integer NOT NULL DEFAULT 14 CHECK (audit_warn_days BETWEEN 0 AND 365),
  updated_by                 uuid REFERENCES users(id),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CHECK (supplier_conditional_min <= supplier_approved_min)
);

-- ---------------------------------------------------------------------------
-- Controlled documents (ISO 9001 clause 7.5)
-- ---------------------------------------------------------------------------

CREATE TABLE qms_documents (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  code                 text NOT NULL,
  title                text NOT NULL,
  doc_type             text NOT NULL CHECK (doc_type IN ('manual', 'policy', 'procedure',
                         'work_instruction', 'form', 'specification', 'plan', 'external')),
  process_area         text,
  iso_clauses          text[] NOT NULL DEFAULT '{}',
  owner_id             uuid REFERENCES users(id),
  review_months        integer CHECK (review_months BETWEEN 1 AND 120),
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'effective', 'obsolete')),
  current_revision     text,
  effective_from       date,
  next_review          date,
  obsolete_reason      text,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE qms_document_revisions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  qms_document_id      uuid NOT NULL REFERENCES qms_documents(id) ON DELETE CASCADE,
  revision             text NOT NULL,
  change_summary       text NOT NULL,
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'in_review', 'rejected', 'effective', 'superseded', 'withdrawn')),
  -- The file (Word / PDF) is an attachment: documents.entity_type = 'qms_revision'.
  prepared_by          uuid REFERENCES users(id),
  approval_round       integer NOT NULL DEFAULT 0,
  approval_request_id  uuid REFERENCES approval_requests(id),
  approved_at          timestamptz,
  effective_from       date,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (qms_document_id, revision)
);
-- One revision in work at a time per document.
CREATE UNIQUE INDEX qms_revision_one_open ON qms_document_revisions (qms_document_id)
  WHERE status IN ('draft', 'in_review', 'rejected');

-- ---------------------------------------------------------------------------
-- Nonconformance (ISO 9001 8.7) and corrective action (10.2)
-- ---------------------------------------------------------------------------

CREATE TABLE ncrs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  title                text NOT NULL,
  description          text,
  source               text NOT NULL CHECK (source IN ('incoming', 'in_process', 'final_inspection',
                         'site', 'customer_complaint', 'supplier', 'internal_audit', 'other')),
  severity             text NOT NULL DEFAULT 'minor' CHECK (severity IN ('minor', 'major', 'critical')),
  detected_on          date NOT NULL,
  detected_by          uuid REFERENCES users(id),
  -- What it concerns (any of)
  tender_id            uuid REFERENCES tenders(id),
  project_id           uuid REFERENCES projects(id),
  product_id           uuid REFERENCES products(id),
  serial_no            text,
  supplier_id          uuid REFERENCES suppliers(id),
  purchase_order_id    uuid REFERENCES purchase_orders(id),
  goods_receipt_id     uuid REFERENCES goods_receipts(id),
  customer_id          uuid REFERENCES customers(id),
  quantity             numeric(18,4) CHECK (quantity IS NULL OR quantity > 0),
  -- Investigation and decision
  containment          text,
  root_cause           text,
  disposition          text CHECK (disposition IN ('use_as_is', 'rework', 'repair', 'scrap',
                         'return_to_supplier', 'regrade')),
  disposition_notes    text,
  -- Cost of poor quality, AED (rework hours, scrap, freight …)
  cost_aed             numeric(14,2) NOT NULL DEFAULT 0 CHECK (cost_aed >= 0),
  capa_required        boolean NOT NULL DEFAULT false,
  status               text NOT NULL DEFAULT 'open'
                       CHECK (status IN ('open', 'investigating', 'dispositioned', 'closed', 'cancelled')),
  closed_by            uuid REFERENCES users(id),
  closed_at            timestamptz,
  closure_notes        text,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX ncrs_status_idx ON ncrs (company_id, status);
CREATE INDEX ncrs_supplier_idx ON ncrs (supplier_id) WHERE supplier_id IS NOT NULL;
CREATE INDEX ncrs_tender_idx ON ncrs (tender_id) WHERE tender_id IS NOT NULL;
CREATE INDEX ncrs_product_idx ON ncrs (product_id) WHERE product_id IS NOT NULL;
CREATE UNIQUE INDEX ncrs_receipt_once ON ncrs (goods_receipt_id, product_id)
  WHERE goods_receipt_id IS NOT NULL AND source = 'incoming' AND status <> 'cancelled';

CREATE TABLE quality_audits (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  kind                 text NOT NULL CHECK (kind IN ('internal', 'certification', 'surveillance',
                         'recertification', 'supplier', 'customer')),
  standard             text NOT NULL DEFAULT 'ISO 9001:2015',
  title                text NOT NULL,
  scope                text,
  process_area         text,
  iso_clauses          text[] NOT NULL DEFAULT '{}',
  planned_date         date NOT NULL,
  lead_auditor_id      uuid REFERENCES users(id),
  external_auditor     text,
  auditee_id           uuid REFERENCES users(id),
  certificate_id       uuid,  -- FK added below (certificates are created after)
  supplier_id          uuid REFERENCES suppliers(id),
  status               text NOT NULL DEFAULT 'planned'
                       CHECK (status IN ('planned', 'in_progress', 'completed', 'closed', 'cancelled')),
  conducted_on         date,
  summary              text,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  -- ISO 9001 9.2.2: auditors do not audit their own work.
  CHECK (lead_auditor_id IS NULL OR auditee_id IS NULL OR lead_auditor_id <> auditee_id)
);

CREATE TABLE capas (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id             uuid NOT NULL REFERENCES companies(id),
  number                 text NOT NULL,
  kind                   text NOT NULL DEFAULT 'corrective' CHECK (kind IN ('corrective', 'preventive')),
  title                  text NOT NULL,
  problem                text NOT NULL,
  ncr_id                 uuid REFERENCES ncrs(id),
  audit_id               uuid REFERENCES quality_audits(id),
  root_cause             text,
  root_cause_method      text CHECK (root_cause_method IN ('five_whys', 'fishbone', 'eight_d', 'other')),
  owner_id               uuid NOT NULL REFERENCES users(id),
  due_date               date NOT NULL,
  status                 text NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open', 'in_progress', 'verification', 'closed', 'cancelled')),
  effectiveness_due      date,
  effectiveness_result   text CHECK (effectiveness_result IN ('effective', 'not_effective')),
  verification_notes     text,
  verified_by            uuid REFERENCES users(id),
  verified_at            timestamptz,
  cancel_reason          text,
  created_by             uuid REFERENCES users(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX capas_status_idx ON capas (company_id, status);

CREATE TABLE capa_actions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capa_id      uuid NOT NULL REFERENCES capas(id) ON DELETE CASCADE,
  line_no      integer NOT NULL,
  description  text NOT NULL,
  owner_id     uuid REFERENCES users(id),
  due_date     date,
  done_at      timestamptz,
  done_by      uuid REFERENCES users(id),
  notes        text,
  UNIQUE (capa_id, line_no)
);

CREATE TABLE audit_findings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id     uuid NOT NULL REFERENCES quality_audits(id) ON DELETE CASCADE,
  line_no      integer NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('major_nc', 'minor_nc', 'observation', 'opportunity')),
  clause       text,
  description  text NOT NULL,
  evidence     text,
  capa_id      uuid REFERENCES capas(id),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_at    timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (audit_id, line_no)
);

-- ---------------------------------------------------------------------------
-- Supplier evaluation (ISO 9001 8.4)
-- ---------------------------------------------------------------------------

ALTER TABLE suppliers
  ADD COLUMN quality_status       text NOT NULL DEFAULT 'not_evaluated'
                                  CHECK (quality_status IN ('not_evaluated', 'approved', 'conditional', 'disapproved')),
  ADD COLUMN quality_score        numeric(5,2),
  ADD COLUMN quality_evaluated_on date,
  ADD COLUMN quality_next_review  date;

CREATE TABLE supplier_evaluations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  number           text NOT NULL,
  supplier_id      uuid NOT NULL REFERENCES suppliers(id),
  kind             text NOT NULL DEFAULT 'periodic' CHECK (kind IN ('initial', 'periodic', 'triggered')),
  period_from      date,
  period_to        date,
  -- [{"code","label","weight","score"}] with score 0-100
  scores           jsonb NOT NULL,
  -- Facts from the ERP for the period, kept as evidence
  metrics          jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_score      numeric(5,2) NOT NULL CHECK (total_score BETWEEN 0 AND 100),
  result           text NOT NULL CHECK (result IN ('approved', 'conditional', 'disapproved')),
  -- Set when the evaluator overrides the result the score gives
  override_reason  text,
  notes            text,
  next_review      date,
  evaluated_by     uuid NOT NULL REFERENCES users(id),
  evaluated_on     date NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX supplier_evaluations_supplier_idx ON supplier_evaluations (supplier_id, evaluated_on DESC);

-- ---------------------------------------------------------------------------
-- Certificates register
-- ---------------------------------------------------------------------------

CREATE TABLE certificates (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                 uuid NOT NULL REFERENCES companies(id),
  code                       text NOT NULL,
  kind                       text NOT NULL CHECK (kind IN ('management_system', 'product', 'icv', 'other')),
  standard                   text NOT NULL,
  title                      text NOT NULL,
  certificate_no             text,
  issuer                     text,
  scope                      text,
  product_id                 uuid REFERENCES products(id),
  product_family             text,
  score                      numeric(6,2),
  issued_on                  date,
  expires_on                 date,
  surveillance_months        integer CHECK (surveillance_months BETWEEN 1 AND 60),
  next_surveillance          date,
  owner_id                   uuid REFERENCES users(id),
  status                     text NOT NULL DEFAULT 'active'
                             CHECK (status IN ('active', 'suspended', 'withdrawn', 'superseded')),
  status_reason              text,
  notes                      text,
  created_by                 uuid REFERENCES users(id),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code),
  CHECK (expires_on IS NULL OR issued_on IS NULL OR expires_on >= issued_on)
);
CREATE INDEX certificates_product_idx ON certificates (product_id) WHERE product_id IS NOT NULL;

ALTER TABLE quality_audits
  ADD CONSTRAINT quality_audits_certificate_fk FOREIGN KEY (certificate_id) REFERENCES certificates(id);

-- Reminders already sent (so the daily job warns once per threshold).
CREATE TABLE quality_reminders (
  company_id    uuid NOT NULL REFERENCES companies(id),
  entity_type   text NOT NULL,
  entity_id     uuid NOT NULL,
  reminder_key  text NOT NULL,
  sent_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, entity_id, reminder_key)
);

-- ---------------------------------------------------------------------------
-- Numbering, permissions, the Quality Manager role and the approval rule
-- for existing companies (new installs get the same from the seed).
-- ---------------------------------------------------------------------------

INSERT INTO document_sequences (company_id, document_type, prefix, padding, reset_yearly, show_year, year_digits)
SELECT c.id, s.type, s.prefix, s.padding, s.yearly, s.yearly, 2
  FROM companies c
 CROSS JOIN (VALUES ('ncr', 'NCR', 4, true), ('capa', 'CAPA', 4, true),
                    ('supplier_evaluation', 'SE', 4, true), ('quality_audit', 'AUD', 4, true),
                    ('certificate', 'CERT', 4, false)) AS s(type, prefix, padding, yearly)
ON CONFLICT (company_id, document_type) DO NOTHING;

INSERT INTO quality_settings (company_id) SELECT id FROM companies ON CONFLICT DO NOTHING;

INSERT INTO permissions (code, description) VALUES
  ('quality.read', 'View the quality system: documents, NCRs, CAPAs, audits, certificates, supplier ratings'),
  ('quality.ncr.raise', 'Report a nonconformance (NCR)'),
  ('quality.manage', 'Run the quality system: NCR decisions, CAPAs, audits, certificates, document register, settings'),
  ('quality.suppliers.evaluate', 'Evaluate and approve suppliers for quality')
ON CONFLICT (code) DO NOTHING;

INSERT INTO roles (code, name, description, is_system)
VALUES ('quality_manager', 'Quality Manager',
        'Owns the quality system (ISO 9001): controlled documents, NCR and CAPA, audits, certificates and supplier approval',
        true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
  FROM roles r
 CROSS JOIN (VALUES ('org.companies.read'), ('approvals.requests.read'), ('approvals.requests.submit'),
                    ('approvals.requests.act'), ('documents.read'), ('documents.upload'),
                    ('crm.customers.read'), ('crm.opportunities.read'), ('engineering.products.read'),
                    ('sales.orders.read'), ('procurement.suppliers.read'), ('procurement.orders.read'),
                    ('inventory.stock.read'), ('projects.read'), ('maintenance.read'), ('service.read'),
                    ('quality.read'), ('quality.ncr.raise'), ('quality.manage'),
                    ('quality.suppliers.evaluate'), ('hr.self'), ('maintenance.request')) AS p(code)
 WHERE r.code = 'quality_manager'
   AND EXISTS (SELECT 1 FROM permissions x WHERE x.code = p.code)
ON CONFLICT DO NOTHING;

-- Everyone who can report a breakdown can also report a nonconformance and
-- read the quality system (documents in force at the point of use).
INSERT INTO role_permissions (role_id, permission_code)
SELECT DISTINCT rp.role_id, p.code
  FROM role_permissions rp
 CROSS JOIN (VALUES ('quality.ncr.raise'), ('quality.read')) AS p(code)
 WHERE rp.permission_code = 'maintenance.request'
ON CONFLICT DO NOTHING;

-- Administrators hold every permission; the CEO and the auditor read quality.
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code FROM roles r
 CROSS JOIN (VALUES ('quality.read'), ('quality.ncr.raise'), ('quality.manage'),
                    ('quality.suppliers.evaluate')) AS p(code)
 WHERE r.code = 'system_admin'
ON CONFLICT DO NOTHING;

INSERT INTO approval_policies (company_id, document_type, name, created_by)
SELECT c.id, 'controlled_document', 'Controlled document approval (starter)', NULL
  FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM approval_policies p
                    WHERE p.company_id = c.id AND p.document_type = 'controlled_document');

INSERT INTO approval_policy_steps (policy_id, sequence, name, approver_kind, approver_role_id, due_hours)
SELECT p.id, 10, 'Quality Manager', 'role', r.id, 72
  FROM approval_policies p
  JOIN roles r ON r.code = 'quality_manager'
 WHERE p.document_type = 'controlled_document'
   AND NOT EXISTS (SELECT 1 FROM approval_policy_steps s WHERE s.policy_id = p.id);
