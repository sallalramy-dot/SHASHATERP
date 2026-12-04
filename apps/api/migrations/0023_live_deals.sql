-- Live deals (Rami, 2026-12-04): every deal carried over from before the ERP
-- runs as a live record, and its quotes are real ERP quotes made from their
-- costing workbooks, editable in the ERP, with the workbook a click away.

-- The costing workbook behind a quotation, and what the ERP last read from it.
ALTER TABLE quotations
  ADD COLUMN workbook_path      text,
  ADD COLUMN costing_sheet_id   uuid REFERENCES legacy_documents(id),
  ADD COLUMN costing_hash       text,
  ADD COLUMN costing_applied_at timestamptz,
  -- Set when the ERP wrote its own edit into the workbook: the next save
  -- read back from Excel is that same edit, not a new one.
  ADD COLUMN costing_echo       boolean NOT NULL DEFAULT false;
CREATE INDEX quotations_workbook_idx ON quotations (company_id, workbook_path)
  WHERE workbook_path IS NOT NULL;

-- Where an option and its lines sit in the workbook, to write ERP edits back.
ALTER TABLE quotation_options ADD COLUMN source_tab text;
ALTER TABLE quotation_lines ADD COLUMN source_ref integer;

-- Supplier POs issued before the ERP become live purchase orders.
ALTER TABLE migration_promotions DROP CONSTRAINT migration_promotions_target_type_check;
ALTER TABLE migration_promotions ADD CONSTRAINT migration_promotions_target_type_check
  CHECK (target_type IN ('opportunity', 'quotation', 'sales_order', 'project',
                         'customer_invoice', 'payment', 'journal', 'purchase_order'));
