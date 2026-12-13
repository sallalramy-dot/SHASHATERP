-- Variations that change the order's items (PRJ-2, closes SO-3; development
-- plan of 2026-12-13).
--
-- A variation order can list the items it changes: more or less of an order
-- line (an omission is a negative quantity) or a new item. Its price and
-- cost are then the sum of those lines. Once approved, the sales order's
-- lines and totals change with it, so purchasing, production, delivery
-- notes and invoicing see the added or removed items. A variation without
-- lines stays a lump sum (extra site days, a design change fee).

CREATE TABLE variation_order_lines (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  variation_order_id          uuid NOT NULL REFERENCES variation_orders (id) ON DELETE CASCADE,
  line_no                     integer NOT NULL CHECK (line_no > 0),
  -- The order line whose quantity changes; none for a new item.
  sales_order_line_id         uuid REFERENCES sales_order_lines (id),
  product_id                  uuid REFERENCES products (id),
  model                       text CHECK (model IS NULL OR length(model) <= 200),
  description                 text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
  uom                         text NOT NULL,
  quantity_change             numeric(18, 4) NOT NULL CHECK (quantity_change <> 0),
  unit_price                  numeric(18, 2) NOT NULL CHECK (unit_price >= 0),
  unit_cost                   numeric(18, 6) NOT NULL CHECK (unit_cost >= 0),
  line_type                   text
                              CHECK (line_type IS NULL OR line_type IN ('product', 'custom', 'bought_in', 'service')),
  -- The order line it created or changed, once approved.
  applied_sales_order_line_id uuid REFERENCES sales_order_lines (id),
  UNIQUE (variation_order_id, line_no),
  -- A new item is added, never taken away.
  CHECK (sales_order_line_id IS NOT NULL OR quantity_change > 0)
);
CREATE INDEX variation_order_lines_vo_idx ON variation_order_lines (variation_order_id);

-- Order lines that a variation added (for the order and its printouts).
ALTER TABLE sales_order_lines ADD COLUMN variation_order_id uuid REFERENCES variation_orders (id);

-- What the approved variation moved the order's net total by, so the order
-- acknowledgement can still show the customer's original PO.
ALTER TABLE variation_orders ADD COLUMN order_amount numeric(18, 2);
