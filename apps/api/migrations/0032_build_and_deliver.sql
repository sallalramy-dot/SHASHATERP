-- Deal-to-cash pack D (2026-12-05): build and deliver.

-- G7 Production orders (light, MES-ready). Components are issued from
-- stock into work in progress; finished units come back into stock at the
-- cost of what was issued, after a passed factory acceptance test (FAT).
ALTER TABLE stock_moves DROP CONSTRAINT IF EXISTS stock_moves_move_type_check;
ALTER TABLE stock_moves ADD CONSTRAINT stock_moves_move_type_check CHECK (move_type IN
  ('receipt', 'inspection', 'transfer', 'issue', 'adjustment', 'supplier_return',
   'production_issue', 'production_receipt'));

ALTER TABLE production_orders
  ADD COLUMN notes text CHECK (notes IS NULL OR length(notes) <= 4000),
  ADD COLUMN created_by uuid REFERENCES users (id),
  ADD COLUMN released_at timestamptz,
  ADD COLUMN released_by uuid REFERENCES users (id),
  ADD COLUMN quantity_done numeric(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN material_cost numeric(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN fat_result text CHECK (fat_result IS NULL OR fat_result IN ('passed', 'failed')),
  ADD COLUMN fat_at timestamptz,
  ADD COLUMN fat_by uuid REFERENCES users (id),
  ADD COLUMN fat_document_id uuid REFERENCES documents (id),
  ADD COLUMN fat_notes text CHECK (fat_notes IS NULL OR length(fat_notes) <= 2000),
  ADD COLUMN completed_at timestamptz,
  ADD COLUMN unit_cost numeric(18, 6),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE production_order_components (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  production_order_id  uuid NOT NULL REFERENCES production_orders (id) ON DELETE CASCADE,
  product_id           uuid NOT NULL REFERENCES products (id),
  quantity_required    numeric(18, 4) NOT NULL CHECK (quantity_required > 0),
  quantity_issued      numeric(18, 4) NOT NULL DEFAULT 0,
  UNIQUE (production_order_id, product_id)
);
CREATE INDEX production_orders_so_idx ON production_orders (sales_order_id);

-- G18 Incoming inspection by rule: per item (as before), per item category,
-- and (default) everything bought for a customer order. Accepted goods for
-- an order are reserved to it.
ALTER TABLE goods_receipt_lines ADD COLUMN put_away_qty numeric(18, 4) NOT NULL DEFAULT 0;
CREATE TABLE inventory_settings (
  company_id            uuid PRIMARY KEY REFERENCES companies (id),
  inspect_categories    text[] NOT NULL DEFAULT '{}',
  inspect_project_goods boolean NOT NULL DEFAULT true,
  updated_by            uuid REFERENCES users (id),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- G8 Installation record: checklist, snags and the customer's sign-off.
CREATE TABLE project_installations (
  project_id         uuid PRIMARY KEY REFERENCES projects (id),
  checklist          jsonb NOT NULL DEFAULT '[]',
  started_at         timestamptz NOT NULL DEFAULT now(),
  started_by         uuid REFERENCES users (id),
  signed_off_at      timestamptz,
  signed_off_by      uuid REFERENCES users (id),
  customer_signatory text CHECK (customer_signatory IS NULL OR length(customer_signatory) <= 200),
  sign_off_document_id uuid REFERENCES documents (id),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE project_snags (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   uuid NOT NULL REFERENCES projects (id),
  description  text NOT NULL CHECK (length(description) BETWEEN 1 AND 1000),
  location     text CHECK (location IS NULL OR length(location) <= 200),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  raised_by    uuid REFERENCES users (id),
  raised_at    timestamptz NOT NULL DEFAULT now(),
  closed_by    uuid REFERENCES users (id),
  closed_at    timestamptz,
  closing_note text CHECK (closing_note IS NULL OR length(closing_note) <= 1000)
);
CREATE INDEX project_snags_project_idx ON project_snags (project_id);

-- G5 Closing a project: status closed with the date.
ALTER TABLE projects ADD COLUMN closed_at timestamptz;

-- Permissions (also synced from the catalog at start-up) and grants.
INSERT INTO permissions (code, description) VALUES
  ('production.orders.read', 'View production orders'),
  ('production.orders.manage', 'Plan, release, issue materials to and complete production orders'),
  ('production.fat.manage', 'Record factory acceptance tests (FAT) of production orders')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
  FROM roles r
  JOIN (VALUES
    ('ops_director', 'production.orders.read'),
    ('ops_director', 'production.orders.manage'),
    ('ops_director', 'production.fat.manage'),
    ('ceo', 'production.orders.read'),
    ('warehouse_manager', 'production.orders.read'),
    ('warehouse_manager', 'production.orders.manage'),
    ('storekeeper', 'production.orders.read'),
    ('engineer', 'production.orders.read'),
    ('engineer', 'production.fat.manage'),
    ('project_manager', 'production.orders.read'),
    ('sales_engineer', 'production.orders.read')
  ) AS p (role, code) ON p.role = r.code
 WHERE r.is_system
ON CONFLICT DO NOTHING;
