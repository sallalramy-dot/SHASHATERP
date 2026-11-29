-- Phase 3 supply chain: suppliers and approved vendor list, purchase
-- requisitions, RFQs with supplier quotes and bid comparison, purchase
-- orders with revisions, warehouses and locations, lots and serials, the
-- append-only stock move ledger with cached balances and weighted-average
-- valuation, goods receipts with inspection and landed costs, transfers,
-- goods issues, reservations, stock adjustments and count sessions.
--
-- Also reserves the MES-facing structures named in the blueprint: a domain
-- event outbox, a production order placeholder and a genealogy table.
--
-- Money is numeric(18,2); unit prices and costs keep 6 decimals. Stock
-- quantities are numeric(18,4) in the product's unit of measure.

-- ---------------------------------------------------------------------------
-- Product master additions
-- ---------------------------------------------------------------------------

ALTER TABLE products
  ADD COLUMN tracking text NOT NULL DEFAULT 'none' CHECK (tracking IN ('none', 'lot', 'serial')),
  ADD COLUMN requires_inspection boolean NOT NULL DEFAULT false,
  ADD COLUMN barcode text;
CREATE UNIQUE INDEX products_barcode_unique ON products (company_id, barcode) WHERE barcode IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Suppliers
-- ---------------------------------------------------------------------------

-- `status` is the approved vendor list: only approved suppliers can receive
-- a purchase order. Prospective suppliers can be invited to quote.
CREATE TABLE suppliers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  code              text NOT NULL,
  name              text NOT NULL,
  name_ar           text,
  status            text NOT NULL DEFAULT 'prospective'
                    CHECK (status IN ('prospective', 'approved', 'on_hold', 'blocked')),
  category          text,
  country           text,
  vat_trn           text,
  trade_license_no  text,
  email             text,
  phone             text,
  website           text,
  address           jsonb NOT NULL DEFAULT '{}'::jsonb,
  contact_name      text,
  contact_email     text,
  contact_phone     text,
  currency          char(3) NOT NULL DEFAULT 'USD',
  payment_terms     text,
  incoterms         text,
  lead_time_days    integer CHECK (lead_time_days >= 0),
  rating            smallint CHECK (rating BETWEEN 1 AND 5),
  bank_details      jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes             text,
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code),
  CONSTRAINT suppliers_vat_trn_format CHECK (vat_trn IS NULL OR vat_trn ~ '^[0-9]{15}$')
);
CREATE INDEX suppliers_name_idx ON suppliers (company_id, lower(name));

-- Supplier price list: what a supplier sells, at what price and lead time.
CREATE TABLE supplier_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  supplier_id     uuid NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  product_id      uuid NOT NULL REFERENCES products(id),
  supplier_sku    text,
  unit_price      numeric(18,6) NOT NULL CHECK (unit_price >= 0),
  currency        char(3) NOT NULL,
  min_order_qty   numeric(18,4) NOT NULL DEFAULT 0 CHECK (min_order_qty >= 0),
  lead_time_days  integer CHECK (lead_time_days >= 0),
  is_preferred    boolean NOT NULL DEFAULT false,
  valid_until     date,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (supplier_id, product_id)
);
CREATE INDEX supplier_items_product_idx ON supplier_items (product_id);
CREATE UNIQUE INDEX supplier_items_one_preferred ON supplier_items (product_id) WHERE is_preferred;

-- ---------------------------------------------------------------------------
-- Warehouses and locations
-- ---------------------------------------------------------------------------

CREATE TABLE warehouses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  site_id     uuid REFERENCES sites(id),
  code        text NOT NULL,
  name        text NOT NULL,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- Zone / rack / shelf / bin, flattened into a code like "A-01-03". Kinds:
-- receiving (dock), storage, quarantine (awaiting inspection), rejected
-- (failed inspection) and shipping (staged for dispatch). Every warehouse
-- gets one receiving, quarantine and rejected location when it is created.
CREATE TABLE locations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  warehouse_id  uuid NOT NULL REFERENCES warehouses(id),
  code          text NOT NULL,
  name          text,
  kind          text NOT NULL DEFAULT 'storage'
                CHECK (kind IN ('receiving', 'storage', 'quarantine', 'rejected', 'shipping')),
  zone          text,
  rack          text,
  shelf         text,
  bin           text,
  barcode       text NOT NULL,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, code),
  UNIQUE (company_id, barcode)
);
CREATE INDEX locations_warehouse_idx ON locations (warehouse_id);

-- ---------------------------------------------------------------------------
-- Lots and serial numbers
-- ---------------------------------------------------------------------------

CREATE TABLE lots (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  product_id     uuid NOT NULL REFERENCES products(id),
  lot_no         text NOT NULL,
  supplier_lot   text,
  expiry_date    date,
  supplier_id    uuid REFERENCES suppliers(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, lot_no)
);

-- One row per physical unit. `status` and `location_id` follow the ledger.
CREATE TABLE serials (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  product_id    uuid NOT NULL REFERENCES products(id),
  serial_no     text NOT NULL,
  lot_id        uuid REFERENCES lots(id),
  status        text NOT NULL DEFAULT 'in_stock'
                CHECK (status IN ('in_stock', 'issued', 'returned_to_supplier', 'scrapped')),
  location_id   uuid REFERENCES locations(id),
  supplier_id   uuid REFERENCES suppliers(id),
  sales_order_id uuid REFERENCES sales_orders(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, serial_no)
);

-- Reserved for MES: which component lots / serials went into which parent
-- serial. No behaviour yet (blueprint, MES readiness).
CREATE TABLE serial_genealogy (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  parent_serial_id      uuid NOT NULL REFERENCES serials(id),
  component_product_id  uuid NOT NULL REFERENCES products(id),
  component_lot_id      uuid REFERENCES lots(id),
  component_serial_id   uuid REFERENCES serials(id),
  quantity              numeric(18,4) NOT NULL CHECK (quantity > 0),
  production_order_id   uuid,
  recorded_at           timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Stock ledger
-- ---------------------------------------------------------------------------

-- Append-only. A NULL from_location means stock entering the company
-- (supplier receipt, positive adjustment); a NULL to_location means stock
-- leaving it (issue to a sales order, negative adjustment, return to
-- supplier). Transfers have both. Quantity is always positive.
CREATE TABLE stock_moves (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  moved_at          timestamptz NOT NULL DEFAULT now(),
  move_type         text NOT NULL CHECK (move_type IN
                      ('receipt', 'inspection', 'transfer', 'issue', 'adjustment', 'supplier_return')),
  product_id        uuid NOT NULL REFERENCES products(id),
  lot_id            uuid REFERENCES lots(id),
  serial_id         uuid REFERENCES serials(id),
  from_location_id  uuid REFERENCES locations(id),
  to_location_id    uuid REFERENCES locations(id),
  quantity          numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom               text NOT NULL,
  -- Company currency (AED) per unit: receipt cost for receipts, the moving
  -- average at the time for everything else.
  unit_cost         numeric(18,6) NOT NULL DEFAULT 0,
  value             numeric(18,2) NOT NULL DEFAULT 0,
  source_type       text NOT NULL,
  source_id         uuid NOT NULL,
  source_line_id    uuid,
  source_number     text,
  sales_order_id    uuid REFERENCES sales_orders(id),
  sales_order_line_id uuid REFERENCES sales_order_lines(id),
  project_reference text,
  reason            text,
  created_by        uuid REFERENCES users(id),
  CONSTRAINT stock_moves_has_location CHECK (from_location_id IS NOT NULL OR to_location_id IS NOT NULL),
  CONSTRAINT stock_moves_serial_qty CHECK (serial_id IS NULL OR quantity = 1)
);
CREATE INDEX stock_moves_product_idx ON stock_moves (company_id, product_id, moved_at DESC);
CREATE INDEX stock_moves_source_idx ON stock_moves (source_type, source_id);
CREATE INDEX stock_moves_from_idx ON stock_moves (from_location_id);
CREATE INDEX stock_moves_to_idx ON stock_moves (to_location_id);

CREATE FUNCTION stock_moves_block_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'stock_moves is append-only (% is not allowed); post a correcting move', TG_OP;
END;
$$;
CREATE TRIGGER stock_moves_no_update BEFORE UPDATE OR DELETE ON stock_moves
  FOR EACH ROW EXECUTE FUNCTION stock_moves_block_changes();
CREATE TRIGGER stock_moves_no_truncate BEFORE TRUNCATE ON stock_moves
  FOR EACH STATEMENT EXECUTE FUNCTION stock_moves_block_changes();

-- Cached on-hand per location and lot, maintained in the same transaction
-- as the moves. Rebuildable from stock_moves at any time.
CREATE TABLE stock_balances (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  product_id   uuid NOT NULL REFERENCES products(id),
  location_id  uuid NOT NULL REFERENCES locations(id),
  lot_id       uuid REFERENCES lots(id),
  quantity     numeric(18,4) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (product_id, location_id, lot_id)
);
CREATE INDEX stock_balances_location_idx ON stock_balances (location_id);

-- Weighted-average valuation per product (company-wide).
CREATE TABLE stock_valuation (
  company_id   uuid NOT NULL REFERENCES companies(id),
  product_id   uuid NOT NULL REFERENCES products(id),
  quantity     numeric(18,4) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  value        numeric(18,2) NOT NULL DEFAULT 0,
  average_cost numeric(18,6) NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, product_id)
);

-- Stock held for a sales order line in a warehouse. Available = on hand in
-- storage, receiving and shipping locations − active reservations.
CREATE TABLE stock_reservations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  product_id           uuid NOT NULL REFERENCES products(id),
  warehouse_id         uuid NOT NULL REFERENCES warehouses(id),
  sales_order_id       uuid REFERENCES sales_orders(id),
  sales_order_line_id  uuid REFERENCES sales_order_lines(id),
  quantity             numeric(18,4) NOT NULL CHECK (quantity > 0),
  issued_qty           numeric(18,4) NOT NULL DEFAULT 0 CHECK (issued_qty >= 0),
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'consumed', 'released')),
  notes                text,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (issued_qty <= quantity)
);
CREATE INDEX stock_reservations_product_idx ON stock_reservations (product_id, warehouse_id) WHERE status = 'active';
CREATE INDEX stock_reservations_so_idx ON stock_reservations (sales_order_id);

CREATE TABLE reorder_rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  product_id    uuid NOT NULL REFERENCES products(id),
  warehouse_id  uuid NOT NULL REFERENCES warehouses(id),
  min_qty       numeric(18,4) NOT NULL CHECK (min_qty >= 0),
  reorder_qty   numeric(18,4) NOT NULL CHECK (reorder_qty > 0),
  is_active     boolean NOT NULL DEFAULT true,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, warehouse_id)
);

-- ---------------------------------------------------------------------------
-- Purchase requisitions
-- ---------------------------------------------------------------------------

CREATE TABLE purchase_requisitions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected',
                                        'partially_ordered', 'ordered', 'cancelled')),
  title               text NOT NULL,
  requested_by        uuid NOT NULL REFERENCES users(id),
  department_id       uuid REFERENCES departments(id),
  needed_by           date,
  warehouse_id        uuid REFERENCES warehouses(id),
  sales_order_id      uuid REFERENCES sales_orders(id),
  project_reference   text,
  source              text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'sales_order', 'reorder')),
  estimated_total     numeric(18,2) NOT NULL DEFAULT 0,
  approval_round      integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX purchase_requisitions_status_idx ON purchase_requisitions (company_id, status);

CREATE TABLE purchase_requisition_lines (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requisition_id       uuid NOT NULL REFERENCES purchase_requisitions(id) ON DELETE CASCADE,
  line_no              integer NOT NULL,
  product_id           uuid REFERENCES products(id),
  description          text NOT NULL,
  quantity             numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom                  text NOT NULL DEFAULT 'EA',
  -- Estimate in AED per unit, from the preferred supplier price or the
  -- product's standard cost.
  estimated_unit_cost  numeric(18,6) NOT NULL DEFAULT 0 CHECK (estimated_unit_cost >= 0),
  suggested_supplier_id uuid REFERENCES suppliers(id),
  needed_by            date,
  sales_order_line_id  uuid REFERENCES sales_order_lines(id),
  -- BoM revision the demand was exploded from (MES/engineering traceability).
  bom_id               uuid REFERENCES boms(id),
  ordered_qty          numeric(18,4) NOT NULL DEFAULT 0 CHECK (ordered_qty >= 0),
  notes                text,
  UNIQUE (requisition_id, line_no)
);
CREATE INDEX purchase_requisition_lines_so_line_idx ON purchase_requisition_lines (sales_order_line_id);

-- ---------------------------------------------------------------------------
-- RFQs and supplier quotes
-- ---------------------------------------------------------------------------

CREATE TABLE rfqs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  number           text NOT NULL,
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft', 'sent', 'awarded', 'cancelled')),
  title            text NOT NULL,
  requisition_id   uuid REFERENCES purchase_requisitions(id),
  response_due     date,
  notes            text,
  awarded_at       timestamptz,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE rfq_lines (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rfq_id               uuid NOT NULL REFERENCES rfqs(id) ON DELETE CASCADE,
  line_no              integer NOT NULL,
  product_id           uuid REFERENCES products(id),
  description          text NOT NULL,
  quantity             numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom                  text NOT NULL DEFAULT 'EA',
  requisition_line_id  uuid REFERENCES purchase_requisition_lines(id),
  UNIQUE (rfq_id, line_no)
);

-- An invited supplier and, once received, their quote header.
CREATE TABLE rfq_suppliers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rfq_id           uuid NOT NULL REFERENCES rfqs(id) ON DELETE CASCADE,
  supplier_id      uuid NOT NULL REFERENCES suppliers(id),
  status           text NOT NULL DEFAULT 'invited'
                   CHECK (status IN ('invited', 'quoted', 'declined', 'awarded', 'not_awarded')),
  quote_reference  text,
  quote_date       date,
  valid_until      date,
  currency         char(3),
  fx_rate          numeric(18,6) CHECK (fx_rate > 0),
  lead_time_days   integer CHECK (lead_time_days >= 0),
  payment_terms    text,
  incoterms        text,
  notes            text,
  UNIQUE (rfq_id, supplier_id)
);

CREATE TABLE rfq_quote_lines (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rfq_supplier_id  uuid NOT NULL REFERENCES rfq_suppliers(id) ON DELETE CASCADE,
  rfq_line_id      uuid NOT NULL REFERENCES rfq_lines(id) ON DELETE CASCADE,
  unit_price       numeric(18,6) NOT NULL CHECK (unit_price >= 0),
  lead_time_days   integer CHECK (lead_time_days >= 0),
  notes            text,
  UNIQUE (rfq_supplier_id, rfq_line_id)
);

-- ---------------------------------------------------------------------------
-- Purchase orders
-- ---------------------------------------------------------------------------

-- One row per PO; `revision` counts changes after issue (Rev 0, Rev 1...).
-- Status: draft → pending_approval → approved → issued → partially_received
-- → received → closed; cancelled. Revising an issued PO puts it back to
-- draft with revision + 1; received quantities stay.
CREATE TABLE purchase_orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  revision            integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'issued',
                                        'partially_received', 'received', 'closed', 'cancelled')),
  supplier_id         uuid NOT NULL REFERENCES suppliers(id),
  order_date          date NOT NULL DEFAULT CURRENT_DATE,
  expected_delivery   date,
  warehouse_id        uuid NOT NULL REFERENCES warehouses(id),
  currency            char(3) NOT NULL,
  -- Supplier currency → company currency (AED), fixed on the PO.
  fx_rate             numeric(18,6) NOT NULL DEFAULT 1 CHECK (fx_rate > 0),
  vat_rate            numeric(5,2) NOT NULL DEFAULT 5.00,
  incoterms           text,
  payment_terms       text,
  delivery_address    text,
  supplier_reference  text,
  requisition_id      uuid REFERENCES purchase_requisitions(id),
  rfq_id              uuid REFERENCES rfqs(id),
  sales_order_id      uuid REFERENCES sales_orders(id),
  project_reference   text,
  subtotal            numeric(18,2) NOT NULL DEFAULT 0,
  vat_amount          numeric(18,2) NOT NULL DEFAULT 0,
  total               numeric(18,2) NOT NULL DEFAULT 0,
  -- Subtotal in AED (drives the approval thresholds).
  total_base          numeric(18,2) NOT NULL DEFAULT 0,
  approval_round      integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  issued_at           timestamptz,
  issued_document_id  uuid REFERENCES documents(id),
  notes               text,
  internal_notes      text,
  buyer_id            uuid REFERENCES users(id),
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX purchase_orders_supplier_idx ON purchase_orders (supplier_id);
CREATE INDEX purchase_orders_status_idx ON purchase_orders (company_id, status);

CREATE TABLE purchase_order_lines (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id    uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  line_no              integer NOT NULL,
  product_id           uuid REFERENCES products(id),
  supplier_sku         text,
  description          text NOT NULL,
  quantity             numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom                  text NOT NULL DEFAULT 'EA',
  unit_price           numeric(18,6) NOT NULL CHECK (unit_price >= 0),
  line_total           numeric(18,2) NOT NULL DEFAULT 0,
  received_qty         numeric(18,4) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  requisition_line_id  uuid REFERENCES purchase_requisition_lines(id),
  rfq_line_id          uuid REFERENCES rfq_lines(id),
  sales_order_line_id  uuid REFERENCES sales_order_lines(id),
  expected_delivery    date,
  UNIQUE (purchase_order_id, line_no)
);
CREATE INDEX purchase_order_lines_req_idx ON purchase_order_lines (requisition_line_id);

-- ---------------------------------------------------------------------------
-- Goods receipts and inspection
-- ---------------------------------------------------------------------------

CREATE TABLE goods_receipts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  purchase_order_id    uuid NOT NULL REFERENCES purchase_orders(id),
  supplier_id          uuid NOT NULL REFERENCES suppliers(id),
  warehouse_id         uuid NOT NULL REFERENCES warehouses(id),
  received_at          timestamptz NOT NULL DEFAULT now(),
  delivery_note        text,
  -- Landed cost charges in AED allocated over the lines by value, e.g.
  -- [{"kind": "freight", "amount": "1200.00"}].
  landed_costs         jsonb NOT NULL DEFAULT '[]'::jsonb,
  landed_cost_total    numeric(18,2) NOT NULL DEFAULT 0,
  notes                text,
  received_by          uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX goods_receipts_po_idx ON goods_receipts (purchase_order_id);

CREATE TABLE goods_receipt_lines (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  goods_receipt_id      uuid NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
  line_no               integer NOT NULL,
  purchase_order_line_id uuid NOT NULL REFERENCES purchase_order_lines(id),
  product_id            uuid NOT NULL REFERENCES products(id),
  quantity              numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom                   text NOT NULL,
  location_id           uuid REFERENCES locations(id),   -- NULL for service lines (no stock)
  lot_id                uuid REFERENCES lots(id),
  serial_ids            uuid[] NOT NULL DEFAULT '{}',
  -- AED per unit: PO price × rate + share of landed costs.
  unit_cost             numeric(18,6) NOT NULL,
  landed_cost           numeric(18,2) NOT NULL DEFAULT 0,
  inspection_status     text NOT NULL DEFAULT 'not_required'
                        CHECK (inspection_status IN ('not_required', 'pending', 'passed', 'failed', 'partial')),
  accepted_qty          numeric(18,4) NOT NULL DEFAULT 0,
  rejected_qty          numeric(18,4) NOT NULL DEFAULT 0,
  returned_qty          numeric(18,4) NOT NULL DEFAULT 0,
  inspection_notes      text,
  inspected_by          uuid REFERENCES users(id),
  inspected_at          timestamptz,
  UNIQUE (goods_receipt_id, line_no),
  CHECK (accepted_qty + rejected_qty <= quantity),
  CHECK (returned_qty <= rejected_qty)
);

-- ---------------------------------------------------------------------------
-- Stock documents: transfers, goods issues, adjustments, counts
-- ---------------------------------------------------------------------------

CREATE TABLE stock_transfers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  number      text NOT NULL,
  notes       text,
  posted_by   uuid REFERENCES users(id),
  posted_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

-- Goods leaving the company to a sales order (delivery / site issue).
CREATE TABLE goods_issues (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  number           text NOT NULL,
  sales_order_id   uuid REFERENCES sales_orders(id),
  project_reference text,
  issued_to        text,
  notes            text,
  posted_by        uuid REFERENCES users(id),
  posted_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

-- Adjustments change on-hand without a supplier or customer (damage,
-- write-off, found stock, count differences). They go through approval
-- (document type 'stock_adjustment', amount = absolute value) before they
-- can be posted.
CREATE TABLE stock_adjustments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'posted', 'cancelled')),
  warehouse_id        uuid NOT NULL REFERENCES warehouses(id),
  reason              text NOT NULL,
  count_session_id    uuid,
  value_change        numeric(18,2) NOT NULL DEFAULT 0,
  approval_amount     numeric(18,2) NOT NULL DEFAULT 0,
  approval_round      integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  posted_at           timestamptz,
  posted_by           uuid REFERENCES users(id),
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE stock_adjustment_lines (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adjustment_id   uuid NOT NULL REFERENCES stock_adjustments(id) ON DELETE CASCADE,
  line_no         integer NOT NULL,
  product_id      uuid NOT NULL REFERENCES products(id),
  location_id     uuid NOT NULL REFERENCES locations(id),
  lot_id          uuid REFERENCES lots(id),
  serial_id       uuid REFERENCES serials(id),
  -- Signed: positive adds stock, negative removes it.
  quantity_change numeric(18,4) NOT NULL CHECK (quantity_change <> 0),
  -- For additions without history, the cost to bring the stock in at (AED).
  unit_cost       numeric(18,6),
  notes           text,
  UNIQUE (adjustment_id, line_no)
);

CREATE TABLE count_sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  number         text NOT NULL,
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'cancelled')),
  warehouse_id   uuid NOT NULL REFERENCES warehouses(id),
  location_id    uuid REFERENCES locations(id),
  adjustment_id  uuid REFERENCES stock_adjustments(id),
  notes          text,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,
  UNIQUE (company_id, number)
);
ALTER TABLE stock_adjustments
  ADD CONSTRAINT stock_adjustments_count_fk FOREIGN KEY (count_session_id) REFERENCES count_sessions(id);

-- Snapshot of what the system expected when the count started, plus what
-- was counted.
CREATE TABLE count_lines (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  count_session_id  uuid NOT NULL REFERENCES count_sessions(id) ON DELETE CASCADE,
  product_id        uuid NOT NULL REFERENCES products(id),
  location_id       uuid NOT NULL REFERENCES locations(id),
  lot_id            uuid REFERENCES lots(id),
  system_qty        numeric(18,4) NOT NULL,
  counted_qty       numeric(18,4) CHECK (counted_qty >= 0),
  counted_by        uuid REFERENCES users(id),
  counted_at        timestamptz,
  UNIQUE NULLS NOT DISTINCT (count_session_id, product_id, location_id, lot_id)
);

-- ---------------------------------------------------------------------------
-- MES readiness
-- ---------------------------------------------------------------------------

-- Domain events written in the same transaction as the change (outbox).
-- A dispatcher (webhooks, MES, finance postings) reads unpublished rows.
CREATE TABLE domain_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  event_type      text NOT NULL,
  aggregate_type  text NOT NULL,
  aggregate_id    uuid NOT NULL,
  payload         jsonb NOT NULL,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz
);
CREATE INDEX domain_events_unpublished_idx ON domain_events (occurred_at) WHERE published_at IS NULL;
CREATE INDEX domain_events_aggregate_idx ON domain_events (aggregate_type, aggregate_id);

-- Placeholder named in the blueprint's ERP–MES contract: released
-- production demand. No behaviour yet; later work adds it without
-- changing the structure.
CREATE TABLE production_orders (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  status               text NOT NULL DEFAULT 'planned'
                       CHECK (status IN ('planned', 'released', 'in_progress', 'completed', 'cancelled')),
  product_id           uuid NOT NULL REFERENCES products(id),
  bom_id               uuid REFERENCES boms(id),
  quantity             numeric(18,4) NOT NULL CHECK (quantity > 0),
  due_date             date,
  warehouse_id         uuid REFERENCES warehouses(id),
  sales_order_id       uuid REFERENCES sales_orders(id),
  sales_order_line_id  uuid REFERENCES sales_order_lines(id),
  project_reference    text,
  mes_reference        text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
ALTER TABLE serial_genealogy
  ADD CONSTRAINT serial_genealogy_production_order_fk FOREIGN KEY (production_order_id) REFERENCES production_orders(id);
