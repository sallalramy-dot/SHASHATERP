-- Deals (standards agreed with Rami, 2026-12-03; docs/standards.md).
--
-- A deal is one end-user requirement. It has one deal ID that never restarts
-- and continues the old quotation counter, so an archived quote number
-- (SHA-QT-26-690) and the deal made from it share the number (690). Under
-- the deal SHASHAT sends quotes to one customer or to several bidders.
-- The inquiry/tender record already models exactly that (bids, options,
-- award, pipeline counted once), so a tender row IS the deal; the separate
-- tender number (SHA-TND) is no longer shown.
--
-- Documents of a deal carry its ID: SHA-INV-26-691-070, SHA-SO-26-691-001 …
-- The running number restarts every January; a document with no deal drops
-- the deal part and takes the next number from the same sequence.

-- ---------------------------------------------------------------------------
-- Deal columns
-- ---------------------------------------------------------------------------

ALTER TABLE tenders
  ADD COLUMN deal_no bigint,
  -- Where an open deal stands. Won, lost and cancelled are the status.
  ADD COLUMN sales_stage text NOT NULL DEFAULT 'quoted'
    CHECK (sales_stage IN ('new', 'presales', 'quoted', 'negotiation', 'on_hold')),
  ADD COLUMN deal_type text NOT NULL DEFAULT 'project'
    CHECK (deal_type IN ('project', 'rental')),
  ADD COLUMN lost_reason_code text
    CHECK (lost_reason_code IN ('price', 'spec', 'timing', 'integrator_lost', 'no_decision',
                                'expired', 'other')),
  -- The 1-year expiry clock runs from the last activity on the deal.
  ADD COLUMN last_activity_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN expiry_extended_to date,
  ADD COLUMN expiry_extension_reason text,
  ADD COLUMN expiry_warned_at timestamptz;

-- Deal ID of existing inquiries: the lowest running number among their
-- quotes (SHA-QT-YY-NNN → NNN). A quote belongs to one inquiry, so the
-- numbers do not collide; if two inquiries still claim the same number the
-- older keeps it and the other gets a new one below.
WITH quote_nos AS (
  SELECT b.tender_id,
         min((regexp_match(coalesce(b.legacy_quote_number, b.quote_number),
                           '^SHA-QT-\d{2}-(\d+)(?:-\d+)?$'))[1]::bigint) AS n
    FROM tender_bids b
   WHERE coalesce(b.legacy_quote_number, b.quote_number) ~ '^SHA-QT-\d{2}-\d+(?:-\d+)?$'
   GROUP BY b.tender_id
), ranked AS (
  SELECT t.id, q.n,
         row_number() OVER (PARTITION BY t.company_id, q.n ORDER BY t.created_at, t.id) AS k
    FROM tenders t JOIN quote_nos q ON q.tender_id = t.id
)
UPDATE tenders t SET deal_no = r.n FROM ranked r WHERE r.id = t.id AND r.k = 1;

-- The deal counter: continues after the quotation counter and every deal ID.
INSERT INTO document_sequences (company_id, document_type, prefix, padding, reset_yearly, show_year, year_digits)
SELECT id, 'deal', 'DEAL', 1, false, false, 2 FROM companies
ON CONFLICT (company_id, document_type) DO NOTHING;

UPDATE document_sequences s
   SET next_value = GREATEST(
         s.next_value,
         COALESCE((SELECT q.next_value FROM document_sequences q
                    WHERE q.company_id = s.company_id AND q.document_type = 'quotation'), 1),
         COALESCE((SELECT max(t.deal_no) + 1 FROM tenders t WHERE t.company_id = s.company_id), 1)),
       updated_at = now()
 WHERE s.document_type = 'deal';

-- Inquiries without a quote number: new deal IDs from the counter.
WITH todo AS (
  SELECT t.id, t.company_id,
         row_number() OVER (PARTITION BY t.company_id ORDER BY t.created_at, t.id) - 1 AS k
    FROM tenders t WHERE t.deal_no IS NULL
), upd AS (
  UPDATE tenders t
     SET deal_no = s.next_value + todo.k
    FROM todo JOIN document_sequences s
      ON s.company_id = todo.company_id AND s.document_type = 'deal'
   WHERE t.id = todo.id
  RETURNING t.company_id
)
UPDATE document_sequences s
   SET next_value = s.next_value + c.n, updated_at = now()
  FROM (SELECT company_id, count(*) AS n FROM upd GROUP BY company_id) c
 WHERE s.company_id = c.company_id AND s.document_type = 'deal';

-- ---------------------------------------------------------------------------
-- Opportunities that belong to no deal become deals of their own (one bid).
-- Go-live opportunities already hang off their inquiry's bids.
-- ---------------------------------------------------------------------------

CREATE TEMPORARY TABLE orphan_opps ON COMMIT DROP AS
SELECT o.id AS opportunity_id, o.company_id, gen_random_uuid() AS tender_id,
       row_number() OVER (PARTITION BY o.company_id ORDER BY o.created_at, o.id) - 1 AS k
  FROM opportunities o
 WHERE NOT EXISTS (SELECT 1 FROM tender_bids b WHERE b.opportunity_id = o.id);

INSERT INTO tenders (id, company_id, number, deal_no, title, end_client, project_ref, status,
                     sales_stage, probability, close_reason, lost_reason_code, closed_at,
                     notes, created_by, created_at, updated_at, last_activity_at)
SELECT x.tender_id, o.company_id, (s.next_value + x.k)::text, s.next_value + x.k, o.title, NULL,
       o.project_reference,
       CASE o.stage WHEN 'won' THEN 'won' WHEN 'lost' THEN 'lost' ELSE 'open' END,
       CASE o.stage WHEN 'lead' THEN 'new' WHEN 'qualified' THEN 'presales'
                    WHEN 'negotiation' THEN 'negotiation' ELSE 'quoted' END,
       o.probability, o.lost_reason, CASE WHEN o.stage = 'lost' THEN 'other' END, o.closed_at,
       o.notes, o.created_by, o.created_at, now(), o.updated_at
  FROM orphan_opps x
  JOIN opportunities o ON o.id = x.opportunity_id
  JOIN document_sequences s ON s.company_id = x.company_id AND s.document_type = 'deal';

INSERT INTO tender_bids (company_id, tender_id, customer_id, integrator_name, opportunity_id,
                         value, currency, bid_date, outcome, created_by, created_at)
SELECT o.company_id, x.tender_id, o.customer_id, c.name, o.id, o.estimated_value, o.currency,
       o.created_at::date,
       CASE o.stage WHEN 'won' THEN 'won' WHEN 'lost' THEN 'lost' ELSE 'open' END,
       o.created_by, o.created_at
  FROM orphan_opps x
  JOIN opportunities o ON o.id = x.opportunity_id
  JOIN customers c ON c.id = o.customer_id;

UPDATE tenders t
   SET winner_bid_id = b.id
  FROM tender_bids b
 WHERE b.tender_id = t.id AND t.status = 'won' AND t.winner_bid_id IS NULL
   AND t.id IN (SELECT tender_id FROM orphan_opps);

UPDATE document_sequences s
   SET next_value = s.next_value + c.n, updated_at = now()
  FROM (SELECT company_id, count(*) AS n FROM orphan_opps GROUP BY company_id) c
 WHERE s.company_id = c.company_id AND s.document_type = 'deal';

ALTER TABLE tenders ALTER COLUMN deal_no SET NOT NULL;
CREATE UNIQUE INDEX tenders_deal_no_uniq ON tenders (company_id, deal_no);

-- Open stage of existing inquiries.
UPDATE tenders t SET sales_stage = 'quoted' WHERE t.status = 'open'
   AND EXISTS (SELECT 1 FROM tender_bids b WHERE b.tender_id = t.id);
UPDATE tenders t SET sales_stage = 'new' WHERE t.status = 'open'
   AND NOT EXISTS (SELECT 1 FROM tender_bids b WHERE b.tender_id = t.id);

-- ---------------------------------------------------------------------------
-- Quotations belong to a deal.
-- ---------------------------------------------------------------------------

ALTER TABLE quotations ADD COLUMN tender_id uuid REFERENCES tenders(id);
CREATE INDEX quotations_tender_idx ON quotations (tender_id);

UPDATE quotations q
   SET tender_id = b.tender_id
  FROM tender_bids b
 WHERE b.company_id = q.company_id
   AND (b.quote_number = q.number OR b.legacy_quote_number = q.number);

UPDATE quotations q
   SET tender_id = b.tender_id
  FROM tender_bids b
 WHERE q.tender_id IS NULL AND q.opportunity_id IS NOT NULL AND b.opportunity_id = q.opportunity_id;

-- Follow-ups, calls and meetings can be logged against a deal; each one
-- restarts the deal's expiry clock.
ALTER TABLE crm_activities ADD COLUMN tender_id uuid REFERENCES tenders(id) ON DELETE CASCADE;
CREATE INDEX crm_activities_tender_idx ON crm_activities (tender_id, created_at DESC);
UPDATE crm_activities a SET tender_id = b.tender_id
  FROM tender_bids b WHERE b.opportunity_id = a.opportunity_id AND a.tender_id IS NULL;

-- Last activity: the latest of the deal's own dates, its bids and quotes.
UPDATE tenders t
   SET last_activity_at = GREATEST(
         t.created_at,
         COALESCE((SELECT max(b.bid_date)::timestamptz FROM tender_bids b WHERE b.tender_id = t.id),
                  t.created_at),
         COALESCE((SELECT max(q.updated_at) FROM quotations q WHERE q.tender_id = t.id),
                  t.created_at),
         COALESCE((SELECT max(a.created_at) FROM crm_activities a WHERE a.tender_id = t.id),
                  t.created_at));

-- ---------------------------------------------------------------------------
-- Numbering: SHA-<TYPE>-YY[-DEAL]-NNN, restart every January.
-- ---------------------------------------------------------------------------

INSERT INTO document_sequences (company_id, document_type, prefix, padding, reset_yearly, show_year, year_digits)
SELECT id, 'delivery_note', 'SHA-DN', 3, true, true, 2 FROM companies
ON CONFLICT (company_id, document_type) DO NOTHING;

UPDATE document_sequences
   SET prefix = CASE document_type
                  WHEN 'customer_invoice' THEN 'SHA-INV'
                  WHEN 'credit_note' THEN 'SHA-CN'
                  WHEN 'sales_order' THEN 'SHA-SO'
                  WHEN 'purchase_order' THEN 'SHA-PO'
                  ELSE prefix END,
       padding = 3, year_digits = 2, show_year = true, reset_yearly = true, updated_at = now()
 WHERE document_type IN ('customer_invoice', 'credit_note', 'sales_order', 'purchase_order',
                         'delivery_note');

-- Continue this year's running number after every number already issued in
-- the new format or the pre-ERP archive (e.g. SHA-INV-26-069 → 070).
CREATE TEMPORARY TABLE used_numbers ON COMMIT DROP AS
SELECT company_id, 'customer_invoice' AS document_type, number FROM customer_invoices
UNION ALL SELECT company_id, 'customer_invoice', number FROM legacy_documents
 WHERE document_type = 'customer_invoice'
UNION ALL SELECT company_id, 'sales_order', number FROM sales_orders
UNION ALL SELECT company_id, 'purchase_order', number FROM purchase_orders
UNION ALL SELECT company_id, 'delivery_note', number FROM goods_issues;

UPDATE document_sequences s
   SET current_year = extract(year FROM now() AT TIME ZONE 'Asia/Dubai')::smallint,
       next_value = CASE
         WHEN s.current_year = extract(year FROM now() AT TIME ZONE 'Asia/Dubai')::smallint
           THEN GREATEST(s.next_value, COALESCE(u.max_no, 0) + 1)
         ELSE COALESCE(u.max_no, 0) + 1 END,
       updated_at = now()
  FROM (
    SELECT d.company_id, d.document_type,
           (SELECT max((regexp_match(n.number, '-(\d+)$'))[1]::bigint)
              FROM used_numbers n
             WHERE n.company_id = d.company_id
               AND n.document_type = (CASE d.document_type WHEN 'credit_note' THEN 'customer_invoice'
                                                         ELSE d.document_type END)
               AND n.number ~ ('^' || d.prefix || '-'
                               || to_char(now() AT TIME ZONE 'Asia/Dubai', 'YY') || '-(\d+-)?\d+$'))
             AS max_no
      FROM document_sequences d
     WHERE d.document_type IN ('customer_invoice', 'credit_note', 'sales_order', 'purchase_order',
                               'delivery_note')
  ) u
 WHERE s.company_id = u.company_id AND s.document_type = u.document_type;

-- ---------------------------------------------------------------------------
-- Customer and supplier codes: SHA-CUS-0001, SHA-SUP-0001.
-- ---------------------------------------------------------------------------

UPDATE customers
   SET code = 'SHA-CUS-' || lpad(((regexp_match(code, '^CUS-0*(\d+)$'))[1]), 4, '0'),
       updated_at = now()
 WHERE code ~ '^CUS-\d+$';
UPDATE suppliers
   SET code = 'SHA-SUP-' || lpad(((regexp_match(code, '^SUP-0*(\d+)$'))[1]), 4, '0'),
       updated_at = now()
 WHERE code ~ '^SUP-\d+$';
UPDATE document_sequences
   SET prefix = CASE document_type WHEN 'customer' THEN 'SHA-CUS' ELSE 'SHA-SUP' END,
       padding = 4, updated_at = now()
 WHERE document_type IN ('customer', 'supplier');
