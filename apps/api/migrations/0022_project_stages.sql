-- Projects follow the deal (standards agreed with Rami, 2026-12-03;
-- docs/standards.md, "Project stages and billing milestones").
--
-- A won deal becomes one project. It moves through 9 stages; customer
-- invoices are raised only from billing milestones marked done with proof
-- (a document or a signed delivery note). An invoice outside a milestone needs
-- a project manager to allow it, with a reason.

ALTER TABLE projects
  ADD COLUMN tender_id uuid REFERENCES tenders(id),
  -- 1 Kick-off · 2 Engineering · 3 Procurement · 4 Production · 5 Delivery ·
  -- 6 Installation and T&C · 7 Handover · 8 Warranty / DLP · 9 Closed
  ADD COLUMN stage smallint NOT NULL DEFAULT 1 CHECK (stage BETWEEN 1 AND 9),
  ADD COLUMN stage_changed_at timestamptz,
  -- Stage 6 only applies when the deal's terms include installation.
  ADD COLUMN includes_installation boolean NOT NULL DEFAULT true,
  ADD COLUMN dlp_ends_on date;

CREATE INDEX projects_tender_idx ON projects (tender_id);

-- The deal of each existing project: its sales order's quotation.
UPDATE projects p
SET tender_id = q.tender_id
FROM sales_orders so
JOIN quotations q ON q.id = so.quotation_id
WHERE so.id = p.sales_order_id AND q.tender_id IS NOT NULL;

-- Stage of existing projects, from their status.
UPDATE projects SET stage = 9 WHERE status IN ('closed', 'cancelled');
UPDATE projects SET stage = 7 WHERE status = 'completed';

-- A milestone belongs to the stage that earns it and is done only with proof.
ALTER TABLE project_milestones
  ADD COLUMN stage smallint CHECK (stage BETWEEN 1 AND 9),
  ADD COLUMN proof_document_id uuid REFERENCES documents(id),
  ADD COLUMN proof_goods_issue_id uuid REFERENCES goods_issues(id),
  ADD COLUMN achieved_by uuid REFERENCES users(id);

-- Purchase orders bought for a project.
ALTER TABLE purchase_orders ADD COLUMN project_id uuid REFERENCES projects(id);
CREATE INDEX purchase_orders_project_idx ON purchase_orders (project_id);
UPDATE purchase_orders po
SET project_id = p.id
FROM projects p
WHERE p.company_id = po.company_id
  AND p.status <> 'cancelled'
  AND (p.sales_order_id = po.sales_order_id
       OR (po.sales_order_id IS NULL AND po.project_reference IS NOT NULL
           AND p.code = po.project_reference));

-- The delivery note an invoice bills, and an allowed exception to milestone billing.
ALTER TABLE customer_invoices
  ADD COLUMN goods_issue_id uuid REFERENCES goods_issues(id),
  ADD COLUMN milestone_exception text,
  ADD COLUMN milestone_exception_by uuid REFERENCES users(id),
  ADD COLUMN milestone_exception_at timestamptz;

-- Invoices already posted stay as they are: the rule applies to new invoices.
