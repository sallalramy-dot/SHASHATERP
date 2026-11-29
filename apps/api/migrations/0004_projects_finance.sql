-- Phase 4 projects and finance: projects with a work breakdown structure,
-- budgets (approved as a baseline) and billing milestones; the chart of
-- accounts with configurable account mappings, fiscal periods and UAE VAT
-- tax codes; journals and the append-only general ledger; customer invoices
-- and credit notes (AR), vendor bills with three-way match (AP), receipts
-- and payments with allocations, bank accounts with statement import and
-- reconciliation, the fixed asset register with depreciation runs, and VAT
-- returns.
--
-- Money is numeric(18,2) in the document currency, with *_base columns in
-- the company currency (AED). The general ledger is always in AED.

-- ---------------------------------------------------------------------------
-- Chart of accounts and configuration
-- ---------------------------------------------------------------------------

CREATE TABLE accounts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  code         text NOT NULL,
  name         text NOT NULL,
  type         text NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  -- Statement grouping: current_asset, bank, receivable, inventory,
  -- fixed_asset, accumulated_depreciation, current_liability, payable, tax,
  -- equity, revenue, other_income, cost_of_sales, operating_expense...
  subtype      text NOT NULL,
  parent_id    uuid REFERENCES accounts(id),
  -- Header accounts group others and cannot be posted to.
  is_postable  boolean NOT NULL DEFAULT true,
  is_active    boolean NOT NULL DEFAULT true,
  description  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- Which account each automatic posting uses (receivable, payable,
-- inventory, grni, vat_output...). Administrators change them in the app.
CREATE TABLE account_mappings (
  company_id  uuid NOT NULL REFERENCES companies(id),
  key         text NOT NULL,
  account_id  uuid NOT NULL REFERENCES accounts(id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, key)
);

CREATE TABLE finance_settings (
  company_id           uuid PRIMARY KEY REFERENCES companies(id),
  -- Emirate of supply for VAT return box 1 when an invoice does not say.
  default_emirate      text NOT NULL DEFAULT 'dubai',
  -- A vendor bill price may differ from the PO price by this much (percent)
  -- before the bill is blocked.
  price_tolerance_pct  numeric(5,2) NOT NULL DEFAULT 2.00 CHECK (price_tolerance_pct >= 0),
  customer_terms_days  integer NOT NULL DEFAULT 30 CHECK (customer_terms_days >= 0),
  supplier_terms_days  integer NOT NULL DEFAULT 30 CHECK (supplier_terms_days >= 0),
  -- Nothing can be posted on or before this date.
  lock_date            date,
  invoice_footer       text,
  bank_details         text,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fiscal_periods (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  fiscal_year  integer NOT NULL,
  period_no    smallint NOT NULL CHECK (period_no BETWEEN 1 AND 12),
  start_date   date NOT NULL,
  end_date     date NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_by    uuid REFERENCES users(id),
  closed_at    timestamptz,
  UNIQUE (company_id, start_date),
  UNIQUE (company_id, fiscal_year, period_no),
  CHECK (end_date >= start_date)
);

-- UAE VAT codes. `kind` decides the VAT return box: standard (box 1 / 9),
-- zero (box 4), exempt (box 5), reverse_charge (box 3 and 10, imported
-- services), import (box 6 and 10, goods through customs), out_of_scope.
CREATE TABLE tax_codes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  code            text NOT NULL,
  name            text NOT NULL,
  direction       text NOT NULL CHECK (direction IN ('output', 'input')),
  kind            text NOT NULL CHECK (kind IN
                    ('standard', 'zero', 'exempt', 'reverse_charge', 'import', 'out_of_scope')),
  rate            numeric(5,2) NOT NULL DEFAULT 0 CHECK (rate >= 0 AND rate <= 100),
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- ---------------------------------------------------------------------------
-- Projects
-- ---------------------------------------------------------------------------

-- `code` is the project reference used across the ERP (requisitions, POs,
-- goods issues carry it as project_reference), e.g. SHA-25-571-9yard-IN.
-- Status: draft → pending_approval (budget) → active → on_hold / completed
-- → closed; cancelled.
CREATE TABLE projects (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  code                  text NOT NULL,
  name                  text NOT NULL,
  status                text NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'pending_approval', 'active', 'on_hold',
                                          'completed', 'closed', 'cancelled')),
  customer_id           uuid REFERENCES customers(id),
  sales_order_id        uuid REFERENCES sales_orders(id),
  project_manager_id    uuid REFERENCES users(id),
  site_id               uuid REFERENCES sites(id),
  location              text,
  start_date            date,
  end_date              date,
  -- Contract value before VAT, AED.
  contract_value        numeric(18,2) NOT NULL DEFAULT 0 CHECK (contract_value >= 0),
  budget_cost           numeric(18,2) NOT NULL DEFAULT 0,
  approved_budget_cost  numeric(18,2),
  budget_revision       integer NOT NULL DEFAULT 0,
  budget_approved_at    timestamptz,
  approval_round        integer NOT NULL DEFAULT 0,
  approval_request_id   uuid REFERENCES approval_requests(id),
  description           text,
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);
CREATE UNIQUE INDEX projects_one_per_sales_order ON projects (sales_order_id)
  WHERE sales_order_id IS NOT NULL AND status <> 'cancelled';

-- Work breakdown structure. Budgets sit on any node; the project budget is
-- the sum of all nodes. `approved_budget_cost` is the baseline.
CREATE TABLE project_wbs (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id            uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id             uuid REFERENCES project_wbs(id),
  code                  text NOT NULL,
  name                  text NOT NULL,
  category              text NOT NULL DEFAULT 'other'
                        CHECK (category IN ('materials', 'labour', 'subcontract', 'equipment',
                                            'engineering', 'logistics', 'other')),
  budget_cost           numeric(18,2) NOT NULL DEFAULT 0 CHECK (budget_cost >= 0),
  approved_budget_cost  numeric(18,2),
  sort_order            integer NOT NULL DEFAULT 0,
  UNIQUE (project_id, code)
);

-- Billing and delivery milestones (advance, delivery, FAT, SAT, handover).
-- A billing milestone carries a percentage of the contract or an amount.
CREATE TABLE project_milestones (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  wbs_id        uuid REFERENCES project_wbs(id),
  name          text NOT NULL,
  due_date      date,
  billing_pct   numeric(5,2) CHECK (billing_pct > 0 AND billing_pct <= 100),
  amount        numeric(18,2) CHECK (amount > 0),
  status        text NOT NULL DEFAULT 'planned'
                CHECK (status IN ('planned', 'achieved', 'invoiced')),
  achieved_at   date,
  invoice_id    uuid,
  sort_order    integer NOT NULL DEFAULT 0,
  notes         text
);
CREATE INDEX project_milestones_project_idx ON project_milestones (project_id);

-- ---------------------------------------------------------------------------
-- Journals and the general ledger
-- ---------------------------------------------------------------------------

-- Manual journals start as drafts with journal_lines and are approved
-- ('journal_entry') before posting. System journals (invoices, receipts,
-- stock) are created posted. Posting writes gl_entries.
CREATE TABLE journals (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  journal_date         date NOT NULL,
  period_id            uuid REFERENCES fiscal_periods(id),
  kind                 text NOT NULL DEFAULT 'system'
                       CHECK (kind IN ('system', 'manual', 'opening', 'reversal')),
  status               text NOT NULL DEFAULT 'posted'
                       CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected',
                                         'posted', 'cancelled')),
  source_type          text,
  source_id            uuid,
  source_number        text,
  description          text NOT NULL,
  reference            text,
  total                numeric(18,2) NOT NULL DEFAULT 0,
  -- Transaction that created it: later postings from the same document in
  -- the same transaction are appended to it instead of opening another.
  txid                 bigint,
  reversal_of          uuid REFERENCES journals(id),
  reversed_by          uuid REFERENCES journals(id),
  approval_round       integer NOT NULL DEFAULT 0,
  approval_request_id  uuid REFERENCES approval_requests(id),
  posted_at            timestamptz,
  posted_by            uuid REFERENCES users(id),
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX journals_source_idx ON journals (source_type, source_id);
CREATE INDEX journals_date_idx ON journals (company_id, journal_date DESC);

-- Lines of a draft manual journal (editable until posted).
CREATE TABLE journal_lines (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id     uuid NOT NULL REFERENCES journals(id) ON DELETE CASCADE,
  line_no        integer NOT NULL,
  account_id     uuid NOT NULL REFERENCES accounts(id),
  debit          numeric(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit         numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  description    text,
  party_type     text CHECK (party_type IN ('customer', 'supplier')),
  party_id       uuid,
  project_id     uuid REFERENCES projects(id),
  wbs_id         uuid REFERENCES project_wbs(id),
  department_id  uuid REFERENCES departments(id),
  tax_code_id    uuid REFERENCES tax_codes(id),
  UNIQUE (journal_id, line_no),
  CHECK (debit = 0 OR credit = 0)
);

-- The general ledger. Append-only: corrections are reversing journals.
-- Every journal balances (checked at commit by a deferred trigger).
CREATE TABLE gl_entries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  journal_id       uuid NOT NULL REFERENCES journals(id),
  line_no          integer NOT NULL,
  posting_date     date NOT NULL,
  period_id        uuid NOT NULL REFERENCES fiscal_periods(id),
  account_id       uuid NOT NULL REFERENCES accounts(id),
  debit            numeric(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit           numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  description      text,
  currency         char(3) NOT NULL DEFAULT 'AED',
  amount_currency  numeric(18,2),
  fx_rate          numeric(18,6) NOT NULL DEFAULT 1,
  party_type       text CHECK (party_type IN ('customer', 'supplier')),
  party_id         uuid,
  project_id       uuid REFERENCES projects(id),
  wbs_id           uuid REFERENCES project_wbs(id),
  department_id    uuid REFERENCES departments(id),
  tax_code_id      uuid REFERENCES tax_codes(id),
  -- A VAT line (as opposed to the net amount the tax code applies to).
  is_tax           boolean NOT NULL DEFAULT false,
  -- What kind of project cost this is (materials from stock, purchased
  -- services, labour...), for project cost reports.
  cost_category    text,
  source_type      text,
  source_id        uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (journal_id, line_no),
  CHECK (debit = 0 OR credit = 0)
);
CREATE INDEX gl_entries_account_idx ON gl_entries (company_id, account_id, posting_date);
CREATE INDEX gl_entries_date_idx ON gl_entries (company_id, posting_date);
CREATE INDEX gl_entries_party_idx ON gl_entries (party_type, party_id);
CREATE INDEX gl_entries_project_idx ON gl_entries (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX gl_entries_tax_idx ON gl_entries (company_id, tax_code_id, posting_date) WHERE tax_code_id IS NOT NULL;

CREATE FUNCTION gl_entries_block_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'gl_entries is append-only (% is not allowed); post a reversing journal', TG_OP;
END;
$$;
CREATE TRIGGER gl_entries_no_update BEFORE UPDATE OR DELETE ON gl_entries
  FOR EACH ROW EXECUTE FUNCTION gl_entries_block_changes();
CREATE TRIGGER gl_entries_no_truncate BEFORE TRUNCATE ON gl_entries
  FOR EACH STATEMENT EXECUTE FUNCTION gl_entries_block_changes();

CREATE FUNCTION gl_entries_check_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  diff numeric;
BEGIN
  SELECT coalesce(sum(debit), 0) - coalesce(sum(credit), 0) INTO diff
    FROM gl_entries WHERE journal_id = NEW.journal_id;
  IF diff <> 0 THEN
    RAISE EXCEPTION 'Journal % does not balance (difference %)', NEW.journal_id, diff;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER gl_entries_balanced AFTER INSERT ON gl_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gl_entries_check_balance();

-- ---------------------------------------------------------------------------
-- Receivables
-- ---------------------------------------------------------------------------

ALTER TABLE sales_order_lines
  ADD COLUMN invoiced_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (invoiced_qty >= 0);

-- Tax invoices and credit notes. Status: draft → posted → partially_paid →
-- paid; a draft can be cancelled. A posted invoice is corrected with a
-- credit note.
CREATE TABLE customer_invoices (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text,
  kind                 text NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'credit_note')),
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected',
                                         'posted', 'partially_paid', 'paid', 'cancelled')),
  customer_id          uuid NOT NULL REFERENCES customers(id),
  sales_order_id       uuid REFERENCES sales_orders(id),
  project_id           uuid REFERENCES projects(id),
  milestone_id         uuid REFERENCES project_milestones(id),
  original_invoice_id  uuid REFERENCES customer_invoices(id),
  invoice_date         date NOT NULL DEFAULT CURRENT_DATE,
  due_date             date,
  currency             char(3) NOT NULL DEFAULT 'AED',
  fx_rate              numeric(18,6) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  emirate              text,
  customer_trn         text,
  customer_reference   text,
  payment_terms        text,
  subtotal             numeric(18,2) NOT NULL DEFAULT 0,
  vat_amount           numeric(18,2) NOT NULL DEFAULT 0,
  total                numeric(18,2) NOT NULL DEFAULT 0,
  total_base           numeric(18,2) NOT NULL DEFAULT 0,
  amount_paid          numeric(18,2) NOT NULL DEFAULT 0,
  approval_round       integer NOT NULL DEFAULT 0,
  approval_request_id  uuid REFERENCES approval_requests(id),
  journal_id           uuid REFERENCES journals(id),
  document_id          uuid REFERENCES documents(id),
  notes                text,
  reason               text,
  posted_at            timestamptz,
  posted_by            uuid REFERENCES users(id),
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX customer_invoices_customer_idx ON customer_invoices (customer_id);
CREATE INDEX customer_invoices_status_idx ON customer_invoices (company_id, status);
ALTER TABLE project_milestones
  ADD CONSTRAINT project_milestones_invoice_fk FOREIGN KEY (invoice_id) REFERENCES customer_invoices(id);

CREATE TABLE customer_invoice_lines (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id           uuid NOT NULL REFERENCES customer_invoices(id) ON DELETE CASCADE,
  line_no              integer NOT NULL,
  description          text NOT NULL,
  quantity             numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom                  text NOT NULL DEFAULT 'EA',
  -- Negative for a discount line.
  unit_price           numeric(18,6) NOT NULL,
  line_total           numeric(18,2) NOT NULL DEFAULT 0,
  tax_code_id          uuid NOT NULL REFERENCES tax_codes(id),
  vat_amount           numeric(18,2) NOT NULL DEFAULT 0,
  account_id           uuid NOT NULL REFERENCES accounts(id),
  project_id           uuid REFERENCES projects(id),
  wbs_id               uuid REFERENCES project_wbs(id),
  sales_order_line_id  uuid REFERENCES sales_order_lines(id),
  UNIQUE (invoice_id, line_no)
);

-- ---------------------------------------------------------------------------
-- Payables
-- ---------------------------------------------------------------------------

ALTER TABLE purchase_order_lines
  ADD COLUMN billed_qty numeric(18,4) NOT NULL DEFAULT 0 CHECK (billed_qty >= 0);

-- Supplier invoices (and debit notes). Lines against a PO line are matched
-- to received quantities (three-way match); other lines go to an expense,
-- asset or accrual account.
CREATE TABLE vendor_bills (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  number                text NOT NULL,
  kind                  text NOT NULL DEFAULT 'bill' CHECK (kind IN ('bill', 'debit_note')),
  status                text NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'posted', 'partially_paid', 'paid', 'cancelled')),
  supplier_id           uuid NOT NULL REFERENCES suppliers(id),
  supplier_invoice_no   text NOT NULL,
  purchase_order_id     uuid REFERENCES purchase_orders(id),
  project_id            uuid REFERENCES projects(id),
  bill_date             date NOT NULL DEFAULT CURRENT_DATE,
  due_date              date,
  currency              char(3) NOT NULL DEFAULT 'AED',
  fx_rate               numeric(18,6) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  subtotal              numeric(18,2) NOT NULL DEFAULT 0,
  vat_amount            numeric(18,2) NOT NULL DEFAULT 0,
  total                 numeric(18,2) NOT NULL DEFAULT 0,
  total_base            numeric(18,2) NOT NULL DEFAULT 0,
  amount_paid           numeric(18,2) NOT NULL DEFAULT 0,
  -- Problems found by the match (price over tolerance, quantity not received).
  match_issues          jsonb NOT NULL DEFAULT '[]'::jsonb,
  journal_id            uuid REFERENCES journals(id),
  notes                 text,
  posted_at             timestamptz,
  posted_by             uuid REFERENCES users(id),
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
-- The same supplier invoice cannot be entered twice.
CREATE UNIQUE INDEX vendor_bills_supplier_invoice_unique
  ON vendor_bills (company_id, supplier_id, lower(supplier_invoice_no)) WHERE status <> 'cancelled';
CREATE INDEX vendor_bills_status_idx ON vendor_bills (company_id, status);

CREATE TABLE vendor_bill_lines (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id                 uuid NOT NULL REFERENCES vendor_bills(id) ON DELETE CASCADE,
  line_no                 integer NOT NULL,
  description             text NOT NULL,
  purchase_order_line_id  uuid REFERENCES purchase_order_lines(id),
  quantity                numeric(18,4) NOT NULL CHECK (quantity > 0),
  unit_price              numeric(18,6) NOT NULL CHECK (unit_price >= 0),
  line_total              numeric(18,2) NOT NULL DEFAULT 0,
  tax_code_id             uuid NOT NULL REFERENCES tax_codes(id),
  vat_amount              numeric(18,2) NOT NULL DEFAULT 0,
  -- NULL for PO lines (they clear goods received not invoiced).
  account_id              uuid REFERENCES accounts(id),
  project_id              uuid REFERENCES projects(id),
  wbs_id                  uuid REFERENCES project_wbs(id),
  UNIQUE (bill_id, line_no),
  CHECK (purchase_order_line_id IS NOT NULL OR account_id IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- Banking and payments
-- ---------------------------------------------------------------------------

CREATE TABLE bank_accounts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  code         text NOT NULL,
  name         text NOT NULL,
  bank_name    text,
  iban         text,
  account_no   text,
  swift        text,
  currency     char(3) NOT NULL DEFAULT 'AED',
  account_id   uuid NOT NULL REFERENCES accounts(id),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code),
  UNIQUE (account_id)
);

-- Customer receipts (direction in) and supplier payments (out). Supplier
-- payments are approved ('payment_voucher') before they post.
CREATE TABLE payments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  direction            text NOT NULL CHECK (direction IN ('in', 'out')),
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected',
                                         'posted', 'cancelled')),
  party_type           text NOT NULL CHECK (party_type IN ('customer', 'supplier')),
  party_id             uuid NOT NULL,
  bank_account_id      uuid NOT NULL REFERENCES bank_accounts(id),
  payment_date         date NOT NULL DEFAULT CURRENT_DATE,
  currency             char(3) NOT NULL,
  fx_rate              numeric(18,6) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  amount               numeric(18,2) NOT NULL CHECK (amount > 0),
  amount_base          numeric(18,2) NOT NULL DEFAULT 0,
  allocated            numeric(18,2) NOT NULL DEFAULT 0,
  method               text NOT NULL DEFAULT 'bank_transfer'
                       CHECK (method IN ('bank_transfer', 'cheque', 'cash', 'card')),
  reference            text,
  notes                text,
  approval_round       integer NOT NULL DEFAULT 0,
  approval_request_id  uuid REFERENCES approval_requests(id),
  journal_id           uuid REFERENCES journals(id),
  posted_at            timestamptz,
  posted_by            uuid REFERENCES users(id),
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX payments_party_idx ON payments (party_type, party_id);

-- What a receipt, payment or credit note settles. Planned allocations of a
-- draft payment live here too and take effect when it posts.
CREATE TABLE payment_allocations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  payment_id      uuid REFERENCES payments(id) ON DELETE CASCADE,
  credit_note_id  uuid REFERENCES customer_invoices(id),
  invoice_id      uuid REFERENCES customer_invoices(id),
  bill_id         uuid REFERENCES vendor_bills(id),
  amount          numeric(18,2) NOT NULL CHECK (amount > 0),
  fx_difference   numeric(18,2) NOT NULL DEFAULT 0,
  applied         boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((payment_id IS NOT NULL) <> (credit_note_id IS NOT NULL)),
  CHECK ((invoice_id IS NOT NULL) <> (bill_id IS NOT NULL))
);
CREATE INDEX payment_allocations_payment_idx ON payment_allocations (payment_id);
CREATE INDEX payment_allocations_invoice_idx ON payment_allocations (invoice_id);
CREATE INDEX payment_allocations_bill_idx ON payment_allocations (bill_id);

CREATE TABLE bank_statements (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  bank_account_id  uuid NOT NULL REFERENCES bank_accounts(id),
  statement_date   date NOT NULL,
  opening_balance  numeric(18,2),
  closing_balance  numeric(18,2),
  file_name        text,
  line_count       integer NOT NULL DEFAULT 0,
  imported_by      uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Amount is signed: money in is positive, money out negative.
CREATE TABLE bank_statement_lines (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  statement_id     uuid NOT NULL REFERENCES bank_statements(id) ON DELETE CASCADE,
  bank_account_id  uuid NOT NULL REFERENCES bank_accounts(id),
  line_date        date NOT NULL,
  description      text NOT NULL,
  reference        text,
  amount           numeric(18,2) NOT NULL CHECK (amount <> 0),
  status           text NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched', 'matched', 'ignored')),
  matched_by       uuid REFERENCES users(id),
  matched_at       timestamptz
);
CREATE INDEX bank_statement_lines_account_idx ON bank_statement_lines (bank_account_id, status);

-- A ledger entry on the bank's GL account is reconciled at most once.
CREATE TABLE bank_matches (
  statement_line_id  uuid NOT NULL REFERENCES bank_statement_lines(id) ON DELETE CASCADE,
  gl_entry_id        uuid NOT NULL UNIQUE REFERENCES gl_entries(id),
  PRIMARY KEY (statement_line_id, gl_entry_id)
);

-- ---------------------------------------------------------------------------
-- Fixed assets
-- ---------------------------------------------------------------------------

CREATE TABLE fixed_assets (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                 uuid NOT NULL REFERENCES companies(id),
  number                     text NOT NULL,
  name                       text NOT NULL,
  category                   text NOT NULL,
  status                     text NOT NULL DEFAULT 'draft'
                             CHECK (status IN ('draft', 'active', 'fully_depreciated', 'disposed')),
  acquisition_date           date NOT NULL,
  in_service_date            date NOT NULL,
  cost                       numeric(18,2) NOT NULL CHECK (cost > 0),
  salvage_value              numeric(18,2) NOT NULL DEFAULT 0 CHECK (salvage_value >= 0),
  useful_life_months         integer NOT NULL CHECK (useful_life_months > 0),
  method                     text NOT NULL DEFAULT 'straight_line' CHECK (method IN ('straight_line')),
  asset_account_id           uuid NOT NULL REFERENCES accounts(id),
  accumulated_account_id     uuid NOT NULL REFERENCES accounts(id),
  expense_account_id         uuid NOT NULL REFERENCES accounts(id),
  accumulated_depreciation   numeric(18,2) NOT NULL DEFAULT 0,
  depreciated_through        date,
  department_id              uuid REFERENCES departments(id),
  project_id                 uuid REFERENCES projects(id),
  vendor_bill_id             uuid REFERENCES vendor_bills(id),
  serial_no                  text,
  location                   text,
  acquisition_journal_id     uuid REFERENCES journals(id),
  disposed_at                date,
  disposal_proceeds          numeric(18,2),
  disposal_journal_id        uuid REFERENCES journals(id),
  notes                      text,
  created_by                 uuid REFERENCES users(id),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  CHECK (salvage_value < cost)
);

CREATE TABLE depreciation_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  period_id    uuid NOT NULL REFERENCES fiscal_periods(id),
  period_end   date NOT NULL,
  total        numeric(18,2) NOT NULL DEFAULT 0,
  asset_count  integer NOT NULL DEFAULT 0,
  journal_id   uuid REFERENCES journals(id),
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, period_id)
);

CREATE TABLE depreciation_lines (
  run_id    uuid NOT NULL REFERENCES depreciation_runs(id) ON DELETE CASCADE,
  asset_id  uuid NOT NULL REFERENCES fixed_assets(id),
  amount    numeric(18,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (run_id, asset_id)
);

-- ---------------------------------------------------------------------------
-- VAT returns
-- ---------------------------------------------------------------------------

CREATE TABLE vat_returns (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  period_start       date NOT NULL,
  period_end         date NOT NULL,
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'filed')),
  boxes              jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_vat         numeric(18,2) NOT NULL DEFAULT 0,
  input_vat          numeric(18,2) NOT NULL DEFAULT 0,
  net_vat            numeric(18,2) NOT NULL DEFAULT 0,
  filing_reference   text,
  filed_at           timestamptz,
  filed_by           uuid REFERENCES users(id),
  journal_id         uuid REFERENCES journals(id),
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start)
);
CREATE INDEX vat_returns_period_idx ON vat_returns (company_id, period_start);
