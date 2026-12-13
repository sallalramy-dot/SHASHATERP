-- Phase 1, sales gates (gap IDs of the 2026-12-13 process review).
--
-- CRM-1 / APR-2  Bid/no-bid (G1) is recorded on the deal: the decision, the
--                reason, who decided and when. The Sales Manager's move of a
--                deal out of New is that decision; a quote cannot go for
--                approval until its deal has a "bid" decision. Deals already
--                past New (or closed) are recorded as decided before the gate.
--                A no-bid closes the deal as lost with reason code no_bid.
-- APR-2          The order review (G3) is the Sales Manager's: converting a
--                quote into a sales order needs sales.orders.review.
-- CRM-2          Quote follow-up reminders 7 and 14 days after a quote is
--                sent. Quotes sent before this change are treated as already
--                reminded, so the first run does not flood anyone.
-- CRM-3          Opportunities are retired (read-only history). The
--                requirements record moves to the deal; an existing record
--                follows its opportunity to the deal (the latest one wins when
--                a deal has several).

-- ---------------------------------------------------------------------------
-- G1 bid/no-bid
-- ---------------------------------------------------------------------------

ALTER TABLE tenders
  ADD COLUMN bid_decision text CHECK (bid_decision IN ('bid', 'no_bid')),
  ADD COLUMN bid_decision_reason text,
  ADD COLUMN bid_decided_by uuid REFERENCES users (id),
  ADD COLUMN bid_decided_at timestamptz;

UPDATE tenders
   SET bid_decision = 'bid',
       bid_decision_reason = 'Recorded before the bid/no-bid gate (G1) was introduced',
       bid_decided_at = created_at
 WHERE sales_stage <> 'new' OR status <> 'open';

ALTER TABLE tenders DROP CONSTRAINT IF EXISTS tenders_lost_reason_code_check;
ALTER TABLE tenders ADD CONSTRAINT tenders_lost_reason_code_check
  CHECK (lost_reason_code IN ('price', 'spec', 'timing', 'integrator_lost', 'no_decision',
                              'expired', 'no_bid', 'other'));

-- ---------------------------------------------------------------------------
-- Permissions: G1 and G3 belong to the Sales Manager (role "manager"), with
-- the Operations Director and the CEO above.
-- ---------------------------------------------------------------------------

INSERT INTO permissions (code, description) VALUES
  ('crm.deals.decide_bid', 'Decide bid or no-bid on a new deal (gate G1, Sales Manager)'),
  ('sales.orders.review',
   'Review a customer PO against the quote and create the sales order (gate G3, Sales Manager)')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code FROM roles r
 CROSS JOIN (VALUES ('crm.deals.decide_bid'), ('sales.orders.review')) AS p(code)
 WHERE r.code IN ('system_admin', 'manager', 'ops_director', 'ceo')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Quote follow-up reminders
-- ---------------------------------------------------------------------------

ALTER TABLE quotations
  ADD COLUMN follow_up_7_at timestamptz,
  ADD COLUMN follow_up_14_at timestamptz;

UPDATE quotations SET follow_up_7_at = sent_at + interval '7 days'
 WHERE sent_at IS NOT NULL AND sent_at <= now() - interval '7 days';
UPDATE quotations SET follow_up_14_at = sent_at + interval '14 days'
 WHERE sent_at IS NOT NULL AND sent_at <= now() - interval '14 days';

-- ---------------------------------------------------------------------------
-- Requirements on the deal
-- ---------------------------------------------------------------------------

ALTER TABLE requirements
  ALTER COLUMN opportunity_id DROP NOT NULL,
  ADD COLUMN tender_id uuid REFERENCES tenders (id),
  ADD CONSTRAINT requirements_subject_check
    CHECK (opportunity_id IS NOT NULL OR tender_id IS NOT NULL);
CREATE UNIQUE INDEX requirements_tender_uidx ON requirements (tender_id)
  WHERE tender_id IS NOT NULL;

UPDATE requirements r SET tender_id = x.tender_id
  FROM (SELECT DISTINCT ON (b.tender_id) b.tender_id, q.id
          FROM requirements q
          JOIN tender_bids b ON b.opportunity_id = q.opportunity_id
         ORDER BY b.tender_id, q.updated_at DESC) x
 WHERE r.id = x.id AND r.tender_id IS NULL;
