-- Phase 1 order review (gap IDs of the 2026-12-13 process review).
--
-- SO-1  The reviewer compares the customer's PO with the accepted quote point
--       by point (items and quantities, payment terms, delivery date,
--       penalties, retention) and records what differs. Kept on the order.
-- SO-2  A customer with overdue invoices needs the Operations Director's
--       release for a new order (finance can still release credit-limit and
--       credit-hold blocks). Whoever released credit cannot also create the
--       order it covers.

ALTER TABLE sales_orders
  ADD COLUMN review_checklist jsonb,
  ADD COLUMN reviewed_by uuid REFERENCES users (id),
  ADD COLUMN reviewed_at timestamptz;

ALTER TABLE credit_releases ADD COLUMN covers_overdue boolean NOT NULL DEFAULT false;
-- Releases still open were given under the old rule: they keep covering
-- overdue invoices until they are used, withdrawn or expire.
UPDATE credit_releases SET covers_overdue = true
 WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now();

INSERT INTO permissions (code, description) VALUES
  ('sales.credit.release_overdue',
   'Release an order for a customer with overdue invoices (Operations Director, order review G3)')
ON CONFLICT (code) DO NOTHING;

-- The Operations Director and the CEO release overdue customers; releasing
-- goes through the credit release screen, so they also hold the override.
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code FROM roles r
 CROSS JOIN (VALUES ('sales.credit.override'), ('sales.credit.release_overdue')) AS p(code)
 WHERE r.code IN ('system_admin', 'ops_director', 'ceo')
ON CONFLICT DO NOTHING;
