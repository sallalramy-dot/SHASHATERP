-- Inquiries (tenders): one project that SHASHAT quotes to one or several
-- system integrators, each possibly with several options. Every quoted
-- option is a row in tender_bids (integrator + option). Only one can win:
-- the integrator's other options close as "not chosen", the other
-- integrators' bids as lost to another integrator. The pipeline and win rate
-- count the inquiry once: the winning value when won, else the option marked
-- likely, else the highest; weighted by the inquiry's probability.

CREATE TABLE tenders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies (id),
  number         text NOT NULL,
  title          text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  end_client     text,
  project_ref    text,
  deadline       date,
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'won', 'lost', 'cancelled')),
  winner_bid_id  uuid,
  close_reason   text,
  -- Grouped automatically (e.g. from migrated quotes) and not yet confirmed.
  needs_review   boolean NOT NULL DEFAULT false,
  probability    smallint NOT NULL DEFAULT 30 CHECK (probability BETWEEN 0 AND 100),
  -- The inquiry workbook (master sheet) in the migrated files.
  master_sheet_path text,
  review_note    text,
  notes          text,
  closed_at      timestamptz,
  created_by     uuid REFERENCES users (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX tenders_status_idx ON tenders (company_id, status);

CREATE TABLE tender_bids (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies (id),
  tender_id            uuid NOT NULL REFERENCES tenders (id) ON DELETE CASCADE,
  customer_id          uuid REFERENCES customers (id),
  integrator_name      text NOT NULL CHECK (length(integrator_name) BETWEEN 1 AND 300),
  quote_number         text,
  -- A quotation from before the ERP (legacy archive, by number).
  legacy_quote_number  text,
  opportunity_id       uuid REFERENCES opportunities (id),
  value                numeric(18,2),
  currency             char(3) NOT NULL DEFAULT 'AED',
  bid_date             date,
  source_path          text,
  option_label         text,
  -- 'budgetary': a budget price given to the end client before it goes to a
  -- contractor or integrator. Kept on the inquiry, outside value and win/loss.
  kind                 text NOT NULL DEFAULT 'bid' CHECK (kind IN ('bid', 'budgetary')),
  is_likely            boolean NOT NULL DEFAULT false,
  -- Terms as quoted (payment, validity, delivery, warranty, incoterms, ...).
  details              jsonb NOT NULL DEFAULT '{}',
  outcome              text NOT NULL DEFAULT 'open' CHECK (outcome IN ('open', 'won', 'lost', 'not_chosen')),
  outcome_reason       text,
  created_by           uuid REFERENCES users (id),
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tender_bids_tender_idx ON tender_bids (tender_id);
CREATE INDEX tender_bids_legacy_idx ON tender_bids (company_id, legacy_quote_number);
CREATE UNIQUE INDEX tender_bids_opportunity_uniq ON tender_bids (opportunity_id) WHERE opportunity_id IS NOT NULL;
ALTER TABLE tenders ADD CONSTRAINT tenders_winner_fk FOREIGN KEY (winner_bid_id) REFERENCES tender_bids (id) ON DELETE SET NULL;

INSERT INTO document_sequences (company_id, document_type, prefix, padding, year_digits)
SELECT id, 'tender', 'SHA-TND', 3, 2 FROM companies
ON CONFLICT (company_id, document_type) DO NOTHING;
