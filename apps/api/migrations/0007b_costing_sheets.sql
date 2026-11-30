-- Costing sheets from the pre-ERP inquiry folders (the QT-NNN workbook with the
-- costing tabs behind each quotation) are archived like the other legacy
-- documents, keyed to their quotation number. Named 0007b so it slots in
-- after the data migration tables on databases that already ran later files.
ALTER TABLE import_records DROP CONSTRAINT IF EXISTS import_records_record_type_check;
ALTER TABLE import_records ADD CONSTRAINT import_records_record_type_check CHECK (record_type IN (
  'customer', 'supplier', 'quotation', 'customer_po', 'customer_invoice', 'supplier_po',
  'costing_sheet'));

ALTER TABLE legacy_documents DROP CONSTRAINT IF EXISTS legacy_documents_document_type_check;
ALTER TABLE legacy_documents ADD CONSTRAINT legacy_documents_document_type_check CHECK (document_type IN (
  'quotation', 'customer_po', 'customer_invoice', 'supplier_po', 'costing_sheet'));
