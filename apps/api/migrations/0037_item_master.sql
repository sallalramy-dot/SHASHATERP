-- Item master to the standard agreed on 3 Dec 2026 (docs/standards.md §4).
--
-- ENG-1  Every item gets a permanent ERP item code SHA-ITM-00001 (one
--        counter, never restarts, never changes). Bought-in items carry
--        brand + manufacturer part number, unique together. SHASHAT's own
--        products get a part number <FAMILY>-<NNNN>-<REV> (LAWN-0012-A;
--        software: BVMS-0001, the version is a field). Families and
--        categories are lists kept in settings; units are a fixed list.
--        Imported products can be marked as duplicates of the one to keep.
-- ENG-4  The supplier price of bought-in items (purchase price) is split from
--        the standard cost of own products, which Manufacturing sets
--        (reviewed by Finance). The old standard_cost column held the
--        purchase price, so it is renamed; standard_cost is a new column in
--        the company currency, empty until Manufacturing sets it.

-- Families of SHASHAT's own products --------------------------------------
CREATE TABLE product_families (
  company_id   uuid NOT NULL REFERENCES companies(id),
  code         text NOT NULL CHECK (code ~ '^[A-Z]{4}$'),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  -- Software: part numbers name the licence type and have no revision letter.
  is_software  boolean NOT NULL DEFAULT false,
  is_active    boolean NOT NULL DEFAULT true,
  -- Next free part number in this family (never reused).
  next_seq     integer NOT NULL DEFAULT 1 CHECK (next_seq BETWEEN 1 AND 10000),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, code)
);
INSERT INTO product_families (company_id, code, name, is_software)
SELECT c.id, f.code, f.name, f.is_software
  FROM companies c
 CROSS JOIN (VALUES
   ('LAWN', 'LawnLED: LED displays', false),
   ('SAHM', 'SAHM: video wall controllers and IP KVM', false),
   ('BVMS', 'BarqVMS: software', true),
   ('BCMS', 'BarqCMS: software', true)
 ) AS f(code, name, is_software)
ON CONFLICT DO NOTHING;

-- Categories: a fixed list kept in settings -------------------------------
CREATE TABLE product_categories (
  company_id  uuid NOT NULL REFERENCES companies(id),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, name)
);
-- The categories the costing-sheet import used, plus any already typed.
INSERT INTO product_categories (company_id, name)
SELECT c.id, x.name
  FROM companies c
 CROSS JOIN (VALUES
   ('LED displays'), ('Video wall & KVM controllers'), ('Audio & AV'), ('Computers & displays'),
   ('Network'), ('Power'), ('Cabling'), ('Mounting & structure'), ('Racks, consoles & furniture'),
   ('Software & licences'), ('Accessories'), ('Spares'), ('Services'), ('Other')
 ) AS x(name)
ON CONFLICT DO NOTHING;
INSERT INTO product_categories (company_id, name)
SELECT DISTINCT company_id, btrim(category)
  FROM products
 WHERE category IS NOT NULL AND length(btrim(category)) BETWEEN 1 AND 100
ON CONFLICT DO NOTHING;
UPDATE products SET category = btrim(category) WHERE category IS DISTINCT FROM btrim(category);

-- Product columns -----------------------------------------------------------
ALTER TABLE products RENAME COLUMN standard_cost TO purchase_price;
COMMENT ON COLUMN products.purchase_price IS
  'Supplier price per unit in cost_currency, before supplier_discount_pct (bought-in items)';

ALTER TABLE products
  ADD COLUMN item_code             text,
  ADD COLUMN brand                 text CHECK (brand IS NULL OR length(btrim(brand)) BETWEEN 1 AND 100),
  ADD COLUMN mpn                   text CHECK (mpn IS NULL OR length(btrim(mpn)) BETWEEN 1 AND 100),
  ADD COLUMN family                text,
  ADD COLUMN part_seq              integer CHECK (part_seq BETWEEN 1 AND 9999),
  ADD COLUMN part_revision         text CHECK (part_revision ~ '^[A-HJ-NP-Z]$'),
  ADD COLUMN software_version      text CHECK (software_version IS NULL OR length(btrim(software_version)) BETWEEN 1 AND 40),
  -- The unit as typed before the fixed list, kept when it could not be mapped.
  ADD COLUMN uom_legacy            text,
  -- Standard cost of one unit in the company currency, owned by Manufacturing.
  ADD COLUMN standard_cost         numeric(18,6) CHECK (standard_cost >= 0),
  ADD COLUMN standard_cost_note    text,
  ADD COLUMN standard_cost_set_by  uuid REFERENCES users(id),
  ADD COLUMN standard_cost_set_at  timestamptz,
  ADD COLUMN duplicate_of          uuid REFERENCES products(id),
  ADD CONSTRAINT products_family_fk FOREIGN KEY (company_id, family)
    REFERENCES product_families (company_id, code),
  ADD CONSTRAINT products_part_check CHECK (
    (part_seq IS NULL OR family IS NOT NULL) AND (part_revision IS NULL OR part_seq IS NOT NULL)),
  ADD CONSTRAINT products_duplicate_check CHECK (duplicate_of IS DISTINCT FROM id);

ALTER TABLE products ADD COLUMN part_number text GENERATED ALWAYS AS (
  CASE WHEN family IS NULL OR part_seq IS NULL THEN NULL
       ELSE family || '-' || lpad(part_seq::text, 4, '0') || COALESCE('-' || part_revision, '')
  END) STORED;

CREATE UNIQUE INDEX products_part_uidx ON products (company_id, family, part_seq)
  WHERE part_seq IS NOT NULL;
-- Brand + manufacturer part number identify a bought-in item (spaces and
-- letter case ignored). Products marked as duplicates step aside.
CREATE UNIQUE INDEX products_brand_mpn_uidx ON products (
  company_id, upper(regexp_replace(brand, '\s', '', 'g')), upper(regexp_replace(mpn, '\s', '', 'g')))
  WHERE brand IS NOT NULL AND mpn IS NOT NULL AND duplicate_of IS NULL;
CREATE INDEX products_duplicate_idx ON products (duplicate_of) WHERE duplicate_of IS NOT NULL;

-- Item codes ---------------------------------------------------------------
WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY company_id ORDER BY created_at, sku) AS n
    FROM products
)
UPDATE products p
   SET item_code = 'SHA-ITM-' || CASE WHEN length(numbered.n::text) >= 5 THEN numbered.n::text
                                      ELSE lpad(numbered.n::text, 5, '0') END
  FROM numbered
 WHERE numbered.id = p.id;

INSERT INTO document_sequences (company_id, document_type, prefix, padding, reset_yearly, show_year, year_digits, next_value)
SELECT c.id, 'item', 'SHA-ITM', 5, false, false, 2,
       (SELECT count(*) FROM products p WHERE p.company_id = c.id) + 1
  FROM companies c
ON CONFLICT (company_id, document_type) DO NOTHING;

ALTER TABLE products ALTER COLUMN item_code SET NOT NULL;
CREATE UNIQUE INDEX products_item_code_uidx ON products (company_id, item_code);

-- Every insert path (screens, imports, scripts) gets the next code; the code
-- never changes afterwards.
CREATE FUNCTION products_item_code() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n bigint;
  pfx text;
  pad smallint;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.item_code IS DISTINCT FROM OLD.item_code THEN
      RAISE EXCEPTION 'An item code never changes (%)', OLD.item_code USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.item_code IS NULL THEN
    UPDATE document_sequences
       SET next_value = next_value + 1, updated_at = now()
     WHERE company_id = NEW.company_id AND document_type = 'item'
    RETURNING next_value - 1, prefix, padding INTO n, pfx, pad;
    IF n IS NULL THEN
      RAISE EXCEPTION 'No numbering configured for item codes';
    END IF;
    NEW.item_code := pfx || '-' || CASE WHEN length(n::text) >= pad THEN n::text ELSE lpad(n::text, pad, '0') END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER products_item_code BEFORE INSERT OR UPDATE OF item_code ON products
  FOR EACH ROW EXECUTE FUNCTION products_item_code();

-- Units: the fixed list -------------------------------------------------------
UPDATE products
   SET uom_legacy = uom
 WHERE lower(btrim(uom)) NOT IN (
   'pcs', 'ea', 'each', 'pc', 'piece', 'pieces', 'no', 'nos', 'no.', 'unit', 'units', 'nr',
   'm', 'mtr', 'mtrs', 'meter', 'meters', 'metre', 'metres', 'lm', 'rm',
   'm²', 'm2', 'sqm', 'sq.m', 'sq m', 'sq.m.',
   'set', 'sets', 'lot', 'lots', 'ls', 'lump sum', 'lumpsum',
   'hour', 'hours', 'hr', 'hrs', 'day', 'days');
UPDATE products
   SET uom = CASE
     WHEN lower(btrim(uom)) IN ('m', 'mtr', 'mtrs', 'meter', 'meters', 'metre', 'metres', 'lm', 'rm') THEN 'm'
     WHEN lower(btrim(uom)) IN ('m²', 'm2', 'sqm', 'sq.m', 'sq m', 'sq.m.') THEN 'm²'
     WHEN lower(btrim(uom)) IN ('set', 'sets') THEN 'set'
     WHEN lower(btrim(uom)) IN ('lot', 'lots', 'ls', 'lump sum', 'lumpsum') THEN 'lot'
     WHEN lower(btrim(uom)) IN ('hour', 'hours', 'hr', 'hrs') THEN 'hour'
     WHEN lower(btrim(uom)) IN ('day', 'days') THEN 'day'
     ELSE 'pcs' END
 WHERE uom NOT IN ('pcs', 'm', 'm²', 'set', 'lot', 'hour', 'day');
ALTER TABLE products ALTER COLUMN uom SET DEFAULT 'pcs';
ALTER TABLE products ADD CONSTRAINT products_uom_check
  CHECK (uom IN ('pcs', 'm', 'm²', 'set', 'lot', 'hour', 'day'));

-- Permissions ------------------------------------------------------------------
INSERT INTO permissions (code, description) VALUES
  ('engineering.standard_cost.manage',
   'Set the standard cost of own products (Manufacturing; Finance reviews)'),
  ('engineering.settings.manage', 'Edit the item master lists: product families and categories')
ON CONFLICT (code) DO NOTHING;
-- Manufacturing has no role of its own yet: the Operations Director holds it.
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
  FROM roles r
 CROSS JOIN (VALUES ('engineering.standard_cost.manage'), ('engineering.settings.manage')) AS p(code)
 WHERE r.code IN ('system_admin', 'ops_director')
ON CONFLICT DO NOTHING;
