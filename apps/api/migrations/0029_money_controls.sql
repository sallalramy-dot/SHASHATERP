-- Deal-to-cash pack A (2026-12-05): money controls found in the walkthrough.
--
-- G2 Revenue on advances: an invoice for a milestone earned before delivery
-- is billing in advance (a contract liability), not sales. Its net goes to
-- the "billing in advance" account and moves to revenue when the project's
-- delivery is proven (signed delivery note) or it reaches handover.
ALTER TABLE customer_invoices
  ADD COLUMN revenue_deferred boolean NOT NULL DEFAULT false,
  ADD COLUMN revenue_released_at timestamptz,
  ADD COLUMN revenue_release_journal_id uuid REFERENCES journals (id);
ALTER TABLE projects ADD COLUMN revenue_released_at timestamptz;

-- G11 Quotation approval by margin as well as amount: a step applies when
-- the amount is at or above min_amount OR the margin is below
-- below_margin_pct (either condition set; both empty = always).
ALTER TABLE approval_policy_steps
  ADD COLUMN below_margin_pct numeric(7, 4)
    CHECK (below_margin_pct IS NULL OR (below_margin_pct >= 0 AND below_margin_pct <= 100));
ALTER TABLE approval_requests ADD COLUMN margin_pct numeric(9, 4);

-- The agreed placeholders (2026-12-03): Ops Director from AED 250,000 or a
-- margin under 50 %; CEO from AED 1,000,000 or a margin under 40 %. Only
-- starter quotation policies still on the old amount-only defaults change.
UPDATE approval_policy_steps s
SET min_amount = 250000, below_margin_pct = 50
FROM approval_policies p
WHERE p.id = s.policy_id AND p.document_type = 'quotation'
  AND s.name = 'Operations Director' AND s.min_amount = 100000 AND s.below_margin_pct IS NULL;
UPDATE approval_policy_steps s
SET min_amount = 1000000, below_margin_pct = 40
FROM approval_policies p
WHERE p.id = s.policy_id AND p.document_type = 'quotation'
  AND s.name = 'CEO' AND s.min_amount = 500000 AND s.below_margin_pct IS NULL;

-- G6 Milestone proof: which kind of document proves the milestone. One
-- document proves one milestone.
ALTER TABLE project_milestones ADD COLUMN proof_kind text
  CHECK (proof_kind IS NULL OR proof_kind IN
    ('contract', 'drawing', 'delivery', 'tc_certificate', 'handover_certificate', 'dlp_certificate', 'any'));
UPDATE project_milestones SET proof_kind = CASE stage
  WHEN 1 THEN 'contract' WHEN 2 THEN 'drawing' WHEN 5 THEN 'delivery'
  WHEN 6 THEN 'tc_certificate' WHEN 7 THEN 'handover_certificate' WHEN 8 THEN 'dlp_certificate'
  ELSE 'any' END
WHERE proof_kind IS NULL;
-- One proof per milestone is enforced when a milestone is marked done (under
-- the project's row lock; a proof belongs to that project or its order). No
-- unique index: milestones closed before this rule may share a file.
