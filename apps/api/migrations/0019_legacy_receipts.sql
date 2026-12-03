-- Payments received against pre-ERP invoices and customer POs.
-- The pre-ERP invoices live in the read-only archive (legacy_documents); what
-- was collected on them comes from SHASHAT's statement-of-account workbooks or
-- is recorded by hand. Each receipt names the invoice(s) and/or PO it pays and
-- the file it was read from, so every inquiry shows invoiced, received and
-- outstanding. ERP invoices keep their own payments in finance.

CREATE TABLE legacy_receipts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies (id),
  -- Invoice numbers as printed (SHA-INV-YY-nnn, SHA-P-INV-YY-nnn); one payment
  -- can cover several invoices.
  invoice_numbers  text[] NOT NULL DEFAULT '{}',
  po_number        text,
  project_ref      text,
  amount           numeric(18, 2) NOT NULL CHECK (amount >= 0),
  currency         text NOT NULL DEFAULT 'AED',
  received_on      date,
  -- The statement date the figure was read as of, when it came from a statement.
  as_of            date,
  source_path      text,
  note             text,
  voided           boolean NOT NULL DEFAULT false,
  created_by       uuid REFERENCES users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (cardinality(invoice_numbers) > 0 OR po_number IS NOT NULL OR project_ref IS NOT NULL)
);
CREATE INDEX legacy_receipts_company ON legacy_receipts (company_id);
CREATE INDEX legacy_receipts_invoices ON legacy_receipts USING gin (invoice_numbers);
