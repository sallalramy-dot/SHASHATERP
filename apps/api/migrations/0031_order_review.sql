-- Deal-to-cash pack C (2026-12-05): from won deal to project kick-off.
--
-- G14 Line types (agreed 2026-12-03): standard product (cost from
-- manufacturing), custom build (engineering estimate), bought-in, plus
-- service (installation, commissioning, training). Services carry no freight
-- and are budgeted under installation.
ALTER TABLE quotation_lines ADD COLUMN line_type text
  CHECK (line_type IS NULL OR line_type IN ('product', 'custom', 'bought_in', 'service'));
ALTER TABLE sales_order_lines
  ADD COLUMN line_type text
    CHECK (line_type IS NULL OR line_type IN ('product', 'custom', 'bought_in', 'service')),
  ADD COLUMN unit_cost_ex_works numeric(18, 6);
UPDATE quotation_lines l SET line_type = CASE
    WHEN p.kind = 'service' THEN 'service'
    WHEN p.kind IN ('finished_good', 'assembly') THEN 'product'
    WHEN l.product_id IS NOT NULL THEN 'bought_in'
    WHEN l.description ~* '(install|commission|testing|training|labou?r|programming|configuration|site work|supervision|maintenance|support)' THEN 'service'
    ELSE 'bought_in' END
FROM quotation_lines l2 LEFT JOIN products p ON p.id = l2.product_id
WHERE l2.id = l.id AND l.line_type IS NULL;
UPDATE sales_order_lines l SET line_type = CASE
    WHEN p.kind = 'service' THEN 'service'
    WHEN p.kind IN ('finished_good', 'assembly') THEN 'product'
    WHEN l.product_id IS NOT NULL THEN 'bought_in'
    WHEN l.description ~* '(install|commission|testing|training|labou?r|programming|configuration|site work|supervision|maintenance|support)' THEN 'service'
    ELSE 'bought_in' END
FROM sales_order_lines l2 LEFT JOIN products p ON p.id = l2.product_id
WHERE l2.id = l.id AND l.line_type IS NULL;

-- G15 Supply only, or supply and install: a term of the quote that the
-- order and the project follow (stage 6 and the T&C milestone).
ALTER TABLE quotations ADD COLUMN includes_installation boolean NOT NULL DEFAULT true;
ALTER TABLE sales_orders ADD COLUMN includes_installation boolean NOT NULL DEFAULT true;

-- G4 Order review when a deal is won: the customer's PO amount is checked
-- against the accepted option; a difference over the tolerance needs a
-- reason, kept on the order. Customers without their own credit limit get
-- the company default (credit releases by finance as before).
ALTER TABLE sales_orders
  ADD COLUMN customer_po_amount numeric(18, 2),
  ADD COLUMN po_difference_reason text CHECK (po_difference_reason IS NULL OR length(po_difference_reason) <= 1000);
ALTER TABLE sales_settings
  ADD COLUMN po_tolerance_pct numeric(5, 2) NOT NULL DEFAULT 1 CHECK (po_tolerance_pct >= 0 AND po_tolerance_pct <= 100),
  ADD COLUMN default_credit_limit numeric(18, 2) DEFAULT 250000 CHECK (default_credit_limit IS NULL OR default_credit_limit >= 0);
