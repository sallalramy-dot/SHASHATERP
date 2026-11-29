-- Platform foundations for the redesign and for future AI and MES links:
--  * who acted: audit rows say whether a person, a service account, the
--    system or (later) an assistant made the change;
--  * a numbered business event feed on the existing outbox, with delivery
--    attempts, so integrations can read events in order from a cursor;
--  * a `reporting` schema of read-only views that the home dashboards use
--    today and that analytics or an assistant can query later, without
--    reaching into module tables.
--
-- No AI is switched on here. See docs/ai-readiness.md.

-- ---------------------------------------------------------------------------
-- Audit: actor type
-- ---------------------------------------------------------------------------
-- Rows written before this migration keep NULL (audit_log is append-only, so
-- they cannot be back-filled).
ALTER TABLE audit_log
  ADD COLUMN actor_type text CHECK (actor_type IN ('user', 'service', 'system', 'assistant'));

-- ---------------------------------------------------------------------------
-- Event outbox: ordered feed and delivery bookkeeping
-- ---------------------------------------------------------------------------
ALTER TABLE domain_events
  ADD COLUMN seq        bigserial,
  ADD COLUMN attempts   integer NOT NULL DEFAULT 0,
  ADD COLUMN last_error text;
CREATE UNIQUE INDEX domain_events_seq_idx ON domain_events (seq);
CREATE INDEX domain_events_company_seq_idx ON domain_events (company_id, seq);

-- ---------------------------------------------------------------------------
-- Reporting views (amounts in the company's base currency)
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS reporting;

-- Invoiced revenue excluding VAT, by month. Credit notes reduce it.
CREATE VIEW reporting.revenue_monthly AS
SELECT
  i.company_id,
  date_trunc('month', i.invoice_date)::date AS month,
  sum(
    CASE WHEN i.kind = 'credit_note' THEN -1 ELSE 1 END
    * round((i.total - i.vat_amount) * i.fx_rate, 2)
  ) AS revenue,
  count(*) AS invoice_count
FROM customer_invoices i
WHERE i.status IN ('posted', 'partially_paid', 'paid')
GROUP BY i.company_id, date_trunc('month', i.invoice_date);

-- Customer invoices with money still to collect.
CREATE VIEW reporting.receivables_open AS
SELECT
  i.company_id,
  i.id AS invoice_id,
  i.number,
  i.customer_id,
  i.invoice_date,
  i.due_date,
  round((i.total - i.amount_paid) * i.fx_rate, 2) AS balance,
  GREATEST(0, current_date - COALESCE(i.due_date, i.invoice_date)) AS days_overdue
FROM customer_invoices i
WHERE i.kind = 'invoice'
  AND i.status IN ('posted', 'partially_paid')
  AND i.total > i.amount_paid;

-- Supplier bills with money still to pay.
CREATE VIEW reporting.payables_open AS
SELECT
  b.company_id,
  b.id AS bill_id,
  b.number,
  b.supplier_id,
  b.bill_date,
  b.due_date,
  round((b.total - b.amount_paid) * b.fx_rate, 2) AS balance
FROM vendor_bills b
WHERE b.kind = 'bill'
  AND b.status IN ('posted', 'partially_paid')
  AND b.total > b.amount_paid;

-- Opportunities by stage. ASSUMPTION: estimated values are in the base
-- currency (the CRM has no FX yet), so the pipeline is indicative.
CREATE VIEW reporting.pipeline_by_stage AS
SELECT
  o.company_id,
  o.stage,
  count(*) AS opportunity_count,
  COALESCE(sum(o.estimated_value), 0) AS value,
  COALESCE(sum(o.estimated_value * o.probability / 100.0), 0) AS weighted_value
FROM opportunities o
WHERE o.stage NOT IN ('won', 'lost')
   OR (o.stage = 'won' AND o.closed_at >= now() - interval '90 days')
GROUP BY o.company_id, o.stage;

-- Sales orders not yet complete, with what is left to invoice.
CREATE VIEW reporting.order_backlog AS
SELECT
  s.company_id,
  s.id AS sales_order_id,
  s.number,
  s.customer_id,
  s.order_date,
  s.requested_delivery,
  s.net_total AS order_value
FROM sales_orders s
WHERE s.status IN ('confirmed', 'in_progress');
