-- Go-live of pre-ERP records: 2025-26 inquiries, quotes, customer POs,
-- invoices and payments become live ERP documents (opportunities,
-- quotations, sales orders, projects, customer invoices, receipts). The
-- archive stays as it is; this table links each archived record to the live
-- document made from it, so the conversion runs once and can be traced.
-- Converted invoices and receipts carry no journal of their own: what was
-- still open at the cut-over date enters the ledger as one opening journal
-- (Rami, 2026-12-02: VAT and corporate tax before go-live were filed outside
-- the ERP).
CREATE TABLE migration_promotions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  source_type  text NOT NULL CHECK (source_type IN ('tender', 'tender_bid', 'legacy_document', 'legacy_receipt', 'cutover')),
  source_id    uuid NOT NULL,
  target_type  text NOT NULL CHECK (target_type IN ('opportunity', 'quotation', 'sales_order', 'project',
                                                    'customer_invoice', 'payment', 'journal')),
  target_id    uuid NOT NULL,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, source_type, source_id, target_type)
);
CREATE INDEX migration_promotions_target_idx ON migration_promotions (target_type, target_id);
