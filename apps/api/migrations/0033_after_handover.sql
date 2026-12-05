-- Deal-to-cash pack E (2026-12-05): after handover.

-- G19 Internal documents PREFIX-YY-NNNN (docs/standards.md). Customer-facing
-- SHA- numbers and masters without a year are not touched. Counters carry on.
ALTER TABLE document_sequences ALTER COLUMN year_digits SET DEFAULT 2;
UPDATE document_sequences
   SET year_digits = 2,
       padding = CASE WHEN padding = 6 THEN 4 ELSE padding END,
       updated_at = now()
 WHERE show_year
   AND prefix NOT LIKE 'SHA-%'
   AND document_type NOT IN ('quotation', 'deal')
   AND (year_digits = 4 OR padding = 6);

-- G9 Retention: a share of each milestone invoice the customer holds back
-- until the end of the defects liability period. Off unless the contract
-- has it (set per project).
ALTER TABLE projects
  ADD COLUMN retention_pct numeric(5, 2) NOT NULL DEFAULT 0
    CHECK (retention_pct >= 0 AND retention_pct <= 20);
ALTER TABLE customer_invoices
  ADD COLUMN retention_amount numeric(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN retention_released_at timestamptz,
  ADD COLUMN retention_release_journal_id uuid REFERENCES journals (id);

-- G9 Variation orders: a priced change to the contract after the PO, with
-- the customer's agreement, approved like a quotation. Approved, it raises
-- the contract the project may bill, its budget and its milestones.
CREATE TABLE variation_orders (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies (id),
  project_id            uuid NOT NULL REFERENCES projects (id),
  number                text NOT NULL,
  title                 text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  description           text CHECK (description IS NULL OR length(description) <= 4000),
  price_change          numeric(18, 2) NOT NULL,
  cost_change           numeric(18, 2) NOT NULL DEFAULT 0,
  customer_reference    text CHECK (customer_reference IS NULL OR length(customer_reference) <= 200),
  customer_document_id  uuid REFERENCES documents (id),
  status                text NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'cancelled')),
  approval_request_id   uuid REFERENCES approval_requests (id),
  approval_round        integer NOT NULL DEFAULT 0,
  approved_at           timestamptz,
  milestone_id          uuid REFERENCES project_milestones (id),
  wbs_id                uuid REFERENCES project_wbs (id),
  created_by            uuid REFERENCES users (id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX variation_orders_project_idx ON variation_orders (project_id);
INSERT INTO document_sequences (company_id, document_type, prefix, padding, reset_yearly, show_year, year_digits)
SELECT id, 'variation_order', 'SHA-VO', 3, true, true, 2 FROM companies
ON CONFLICT (company_id, document_type) DO NOTHING;

-- G21 Post-dated cheques received from customers: held until their date,
-- then deposited; a bounced cheque is flagged.
CREATE TABLE customer_cheques (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies (id),
  customer_id   uuid NOT NULL REFERENCES customers (id),
  cheque_no     text NOT NULL CHECK (length(cheque_no) BETWEEN 1 AND 50),
  bank_name     text NOT NULL CHECK (length(bank_name) BETWEEN 1 AND 200),
  cheque_date   date NOT NULL,
  amount        numeric(18, 2) NOT NULL CHECK (amount > 0),
  currency      text NOT NULL DEFAULT 'AED',
  invoice_ids   uuid[] NOT NULL DEFAULT '{}',
  status        text NOT NULL DEFAULT 'held'
                CHECK (status IN ('held', 'deposited', 'cleared', 'bounced', 'returned')),
  payment_id    uuid REFERENCES payments (id),
  notes         text CHECK (notes IS NULL OR length(notes) <= 1000),
  received_by   uuid REFERENCES users (id),
  received_at   timestamptz NOT NULL DEFAULT now(),
  status_at     timestamptz,
  status_by     uuid REFERENCES users (id),
  UNIQUE (company_id, customer_id, bank_name, cheque_no)
);
CREATE INDEX customer_cheques_due_idx ON customer_cheques (company_id, status, cheque_date);

-- G21 The statement of account can be emailed like the other documents.
ALTER TABLE outbound_emails DROP CONSTRAINT IF EXISTS outbound_emails_document_type_check;
ALTER TABLE outbound_emails ADD CONSTRAINT outbound_emails_document_type_check CHECK (document_type IN
  ('quotation', 'sales_order', 'goods_issue', 'customer_invoice', 'purchase_order', 'customer_statement'));
