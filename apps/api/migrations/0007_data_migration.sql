-- Data migration from SHASHAT's pre-ERP files (OneDrive sheets and PDFs).
--
-- An extractor outside the ERP reads the files and produces a batch of
-- proposed records. The batch is staged here; a person reviews each record
-- (approve, fix or reject); only approved records are loaded, through the
-- ERP's own services so numbering, audit and the other controls apply.
-- Every staged and loaded record keeps the path of the file it came from.
--
-- Closed history (old quotations, invoices and POs) is kept as read-only
-- legacy documents. It is not replayed into stock, the GL or the approval
-- engine. See docs/data-migration.md.

CREATE TABLE import_batches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies (id),
  name        text NOT NULL,
  source      text NOT NULL,
  extractor   text,
  status      text NOT NULL DEFAULT 'staged'
              CHECK (status IN ('staged', 'loaded', 'discarded')),
  created_by  uuid REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  loaded_by   uuid REFERENCES users (id),
  loaded_at   timestamptz
);
CREATE INDEX import_batches_company_idx ON import_batches (company_id, created_at DESC);

CREATE TABLE import_records (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id       uuid NOT NULL REFERENCES import_batches (id) ON DELETE CASCADE,
  company_id     uuid NOT NULL REFERENCES companies (id),
  record_type    text NOT NULL CHECK (record_type IN (
                   'customer', 'supplier', 'quotation', 'customer_po',
                   'customer_invoice', 'supplier_po')),
  reference      text,
  data           jsonb NOT NULL,
  source_path    text NOT NULL,
  source_locator text,
  confidence     numeric(4, 3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  flags          jsonb NOT NULL DEFAULT '[]',
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'approved', 'rejected', 'loaded', 'failed')),
  review_note    text,
  reviewed_by    uuid REFERENCES users (id),
  reviewed_at    timestamptz,
  target_type    text,
  target_id      uuid,
  load_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX import_records_batch_idx ON import_records (batch_id, record_type, status);

-- Read-only archive of documents raised before the ERP.
CREATE TABLE legacy_documents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies (id),
  document_type    text NOT NULL CHECK (document_type IN (
                     'quotation', 'customer_po', 'customer_invoice', 'supplier_po')),
  number           text NOT NULL,
  document_date    date,
  customer_id      uuid REFERENCES customers (id),
  supplier_id      uuid REFERENCES suppliers (id),
  party_name       text,
  project_ref      text,
  currency         text NOT NULL DEFAULT 'AED',
  net_amount       numeric(18, 2),
  vat_amount       numeric(18, 2),
  total_amount     numeric(18, 2),
  data             jsonb NOT NULL DEFAULT '{}',
  source_path      text NOT NULL,
  import_record_id uuid REFERENCES import_records (id),
  created_by       uuid REFERENCES users (id),
  -- A document revised in OneDrive before go-live is loaded again as a new row
  -- with the next revision; the archive stays append-only and shows the latest.
  revision         integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT legacy_documents_number_uniq UNIQUE (company_id, document_type, number, revision)
);
CREATE INDEX legacy_documents_customer_idx ON legacy_documents (customer_id);
CREATE INDEX legacy_documents_supplier_idx ON legacy_documents (supplier_id);

CREATE FUNCTION legacy_documents_block_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'legacy_documents is read-only (% is not allowed)', TG_OP;
END;
$$;
CREATE TRIGGER legacy_documents_no_update BEFORE UPDATE OR DELETE ON legacy_documents
  FOR EACH ROW EXECUTE FUNCTION legacy_documents_block_changes();
CREATE TRIGGER legacy_documents_no_truncate BEFORE TRUNCATE ON legacy_documents
  FOR EACH STATEMENT EXECUTE FUNCTION legacy_documents_block_changes();
