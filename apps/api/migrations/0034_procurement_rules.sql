-- Phase 1 purchasing rules (gap IDs of the 2026-12-13 process review).
--
-- PUR-1  Every purchase requisition is charged to a deal (sales order or
--        project) or to a cost centre, never neither. Companies with no
--        departments get a starter list of cost centres, editable under
--        Administration › Company.
-- PUR-2  From a set amount (AED, before VAT) a purchase order needs quotes
--        from three suppliers (an RFQ) or a written single-source reason.
-- PUR-4  Finance approves suppliers onto the approved vendor list; the
--        person who created a supplier cannot approve it.

INSERT INTO departments (company_id, code, name)
SELECT c.id, d.code, d.name
  FROM companies c
 CROSS JOIN (VALUES ('MGT', 'Management and administration'), ('SAL', 'Sales'),
                    ('PRE', 'Pre-sales engineering'), ('PRJ', 'Projects and installation'),
                    ('PRD', 'Production'), ('SCM', 'Procurement and stores'),
                    ('QA', 'Quality'), ('SRV', 'Service'), ('FIN', 'Finance'),
                    ('HR', 'Human resources')) AS d(code, name)
 WHERE NOT EXISTS (SELECT 1 FROM departments x WHERE x.company_id = c.id)
ON CONFLICT (company_id, code) DO NOTHING;

CREATE TABLE procurement_settings (
  company_id            uuid PRIMARY KEY REFERENCES companies (id),
  -- Quotes needed on a purchase order of this amount or more.
  min_quotes            integer NOT NULL DEFAULT 3 CHECK (min_quotes BETWEEN 1 AND 10),
  quotes_required_from  numeric(18, 2) NOT NULL DEFAULT 20000 CHECK (quotes_required_from >= 0),
  updated_by            uuid REFERENCES users (id),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE purchase_orders ADD COLUMN single_source_reason text;

ALTER TABLE suppliers
  ADD COLUMN approved_by    uuid REFERENCES users (id),
  ADD COLUMN approved_at    timestamptz,
  ADD COLUMN approval_note  text;

INSERT INTO permissions (code, description) VALUES
  ('procurement.suppliers.approve', 'Approve suppliers onto the approved vendor list (Finance)'),
  ('procurement.settings.manage', 'Set the purchasing rules, such as quotes needed from an amount')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, 'procurement.suppliers.approve' FROM roles r
 WHERE r.code IN ('system_admin', 'finance_manager', 'ceo', 'ops_director')
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, 'procurement.settings.manage' FROM roles r
 WHERE r.code IN ('system_admin', 'finance_manager', 'ops_director')
ON CONFLICT DO NOTHING;
