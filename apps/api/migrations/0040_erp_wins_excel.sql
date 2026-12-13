-- The ERP wins over Excel (QUO-1, DOC-1; rules agreed with Rami on
-- 3 Dec 2026, decision 4 of the development plan of 2026-12-13).
--
-- * Every deal gets its folder in OneDrive, in the current structure
--   (Inquires/SHA-QT-YY-DEAL <title>), when it opens.
-- * The ERP writes its own copy of each quote's costing sheet into that
--   folder on every save, and the PDF the customer received when the quote
--   is sent. Excel never changes a quote by itself any more.
-- * A sheet saved in Excel (the ERP's copy, or an old SHASHAT workbook) is
--   kept as an edit waiting for a person: they compare it with the quote and
--   import it (the quote then needs approval again) or dismiss it.

-- Where deal folders live, relative to the connected OneDrive folder.
ALTER TABLE onedrive_sources ADD COLUMN deals_folder text NOT NULL DEFAULT 'Inquires'
  CHECK (length(btrim(deals_folder)) BETWEEN 1 AND 200);

-- The deal's OneDrive folder, once the ERP found or made it.
ALTER TABLE tenders ADD COLUMN folder_item_id text;
ALTER TABLE tenders ADD COLUMN folder_path text;

-- Files the ERP writes to OneDrive, done in the background so a save never
-- waits for (or fails on) Microsoft. One pending write per quote and kind:
-- a write always sends the quote as it is when it runs.
CREATE TABLE onedrive_writes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies (id),
  kind            text NOT NULL CHECK (kind IN ('deal_folder', 'costing_sheet', 'quote_pdf')),
  tender_id       uuid REFERENCES tenders (id),
  quotation_id    uuid REFERENCES quotations (id),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Counts the requests folded into this row: a write marks it done only if
  -- no save asked again while it ran.
  requests        integer NOT NULL DEFAULT 1 CHECK (requests >= 1),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  -- Where the file went (path in the connected folder) and its web address.
  path            text,
  web_url         text,
  requested_by    uuid REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  done_at         timestamptz,
  CHECK ((kind = 'deal_folder') = (quotation_id IS NULL)),
  CHECK (kind <> 'deal_folder' OR tender_id IS NOT NULL),
  CHECK ((status = 'done') = (done_at IS NOT NULL))
);
CREATE UNIQUE INDEX onedrive_writes_pending_quote ON onedrive_writes (quotation_id, kind)
  WHERE status = 'pending' AND quotation_id IS NOT NULL;
CREATE UNIQUE INDEX onedrive_writes_pending_deal ON onedrive_writes (tender_id)
  WHERE status = 'pending' AND kind = 'deal_folder';
CREATE INDEX onedrive_writes_due ON onedrive_writes (company_id, next_attempt_at)
  WHERE status = 'pending';
CREATE INDEX onedrive_writes_quote ON onedrive_writes (quotation_id);

-- The ERP's copy of a quote's costing sheet: one workbook per quote number
-- (it always shows the latest revision).
CREATE TABLE quote_sheets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies (id),
  number        text NOT NULL,
  -- The revision the workbook shows.
  quotation_id  uuid NOT NULL REFERENCES quotations (id),
  revision      integer NOT NULL,
  item_id       text NOT NULL,
  path          text NOT NULL,
  web_url       text,
  -- OneDrive's content tag as the ERP last saw the file (its own write or a
  -- save in Excel it has read), and the tag of its own last write: the file
  -- is rewritten whenever it no longer holds that write.
  ctag          text,
  written_ctag  text,
  -- Hash of the figures written, to tell a real edit from a re-save.
  content_hash  text NOT NULL,
  written_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX quote_sheets_item ON quote_sheets (item_id);

-- A costing sheet saved in Excel, waiting for a person to import or dismiss.
CREATE TABLE quote_sheet_edits (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies (id),
  number             text NOT NULL,
  -- erp_copy: the ERP's own workbook (its figures in data); workbook: an old
  -- SHASHAT workbook, read into the archive as a costing-sheet revision.
  source             text NOT NULL CHECK (source IN ('erp_copy', 'workbook')),
  legacy_document_id uuid REFERENCES legacy_documents (id),
  data               jsonb,
  path               text,
  saved_at           timestamptz,
  found_at           timestamptz NOT NULL DEFAULT now(),
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'imported', 'dismissed', 'superseded')),
  -- The revision it was imported into.
  quotation_id       uuid REFERENCES quotations (id),
  decided_by         uuid REFERENCES users (id),
  decided_at         timestamptz,
  note               text CHECK (note IS NULL OR length(note) <= 1000),
  CHECK (source <> 'workbook' OR legacy_document_id IS NOT NULL),
  CHECK (source <> 'erp_copy' OR data IS NOT NULL),
  CHECK ((status IN ('imported', 'dismissed')) = (decided_at IS NOT NULL))
);
CREATE UNIQUE INDEX quote_sheet_edits_pending ON quote_sheet_edits (company_id, number)
  WHERE status = 'pending';
