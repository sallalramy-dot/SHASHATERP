-- Phase 2 commercial modules: CRM, product master and bills of material,
-- costing settings, quotations (options, sections, lines, revisions) and
-- sales orders.
--
-- Money is numeric(18,2) in the company currency (AED) unless stated.
-- Unit costs keep 6 decimals because supplier prices arrive in USD per m²
-- and similar units. Percentages are stored as percent (20 = 20 %).

-- ---------------------------------------------------------------------------
-- Document numbering: 2-digit years and hyphens in prefixes, so SHASHAT's
-- existing quote numbers (SHA-QT-25-571) can be reproduced.
-- ---------------------------------------------------------------------------

ALTER TABLE document_sequences
  ADD COLUMN year_digits smallint NOT NULL DEFAULT 4 CHECK (year_digits IN (2, 4));

-- ---------------------------------------------------------------------------
-- CRM
-- ---------------------------------------------------------------------------

CREATE TABLE customers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  code                text NOT NULL,
  name                text NOT NULL,
  name_ar             text,
  kind                text NOT NULL DEFAULT 'company'
                      CHECK (kind IN ('company', 'government', 'individual')),
  status              text NOT NULL DEFAULT 'active'
                      CHECK (status IN ('prospect', 'active', 'on_hold', 'inactive')),
  industry            text,
  vat_trn             text,
  trade_license_no    text,
  email               text,
  phone               text,
  website             text,
  billing_address     jsonb NOT NULL DEFAULT '{}'::jsonb,
  shipping_address    jsonb NOT NULL DEFAULT '{}'::jsonb,
  payment_terms       text,
  credit_limit        numeric(18,2),
  currency            char(3) NOT NULL DEFAULT 'AED',
  account_manager_id  uuid REFERENCES users(id),
  notes               text,
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code),
  CONSTRAINT customers_vat_trn_format CHECK (vat_trn IS NULL OR vat_trn ~ '^[0-9]{15}$')
);
CREATE INDEX customers_name_idx ON customers (company_id, lower(name));

CREATE TABLE contacts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  customer_id  uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name         text NOT NULL,
  job_title    text,
  email        text,
  phone        text,
  mobile       text,
  is_primary   boolean NOT NULL DEFAULT false,
  is_active    boolean NOT NULL DEFAULT true,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contacts_customer_idx ON contacts (customer_id);
CREATE UNIQUE INDEX contacts_one_primary ON contacts (customer_id) WHERE is_primary;

-- Sales pipeline. Stages are fixed in code so reports stay comparable;
-- probability defaults from the stage but can be overridden.
CREATE TABLE opportunities (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  customer_id          uuid NOT NULL REFERENCES customers(id),
  contact_id           uuid REFERENCES contacts(id),
  title                text NOT NULL,
  project_reference    text,          -- e.g. SHA-25-571-ACME-IN
  stage                text NOT NULL DEFAULT 'lead'
                       CHECK (stage IN ('lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost')),
  probability          smallint NOT NULL DEFAULT 10 CHECK (probability BETWEEN 0 AND 100),
  estimated_value      numeric(18,2),
  currency             char(3) NOT NULL DEFAULT 'AED',
  expected_close_date  date,
  source               text,
  owner_id             uuid REFERENCES users(id),
  lost_reason          text,
  notes                text,
  closed_at            timestamptz,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX opportunities_customer_idx ON opportunities (customer_id);
CREATE INDEX opportunities_stage_idx ON opportunities (company_id, stage);

-- Calls, meetings, notes and follow-ups against a customer or opportunity.
CREATE TABLE crm_activities (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  customer_id     uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  opportunity_id  uuid REFERENCES opportunities(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('note', 'call', 'meeting', 'email', 'task')),
  subject         text NOT NULL,
  body            text,
  due_at          timestamptz,
  done_at         timestamptz,
  owner_id        uuid REFERENCES users(id),
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_activities_customer_idx ON crm_activities (customer_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Product master and bills of material
-- ---------------------------------------------------------------------------

-- One row per SKU. `sku` is the model code printed on quotations
-- (e.g. LawnLED-P1.8S-IN-COB-H) and the stable id a future MES uses.
CREATE TABLE products (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id               uuid NOT NULL REFERENCES companies(id),
  sku                      text NOT NULL,
  name                     text NOT NULL,
  description              text,          -- long sales description, copied onto quotation lines
  kind                     text NOT NULL DEFAULT 'component'
                           CHECK (kind IN ('finished_good', 'assembly', 'component', 'raw_material', 'service')),
  category                 text,
  uom                      text NOT NULL DEFAULT 'EA',
  is_purchased             boolean NOT NULL DEFAULT true,
  is_manufactured          boolean NOT NULL DEFAULT false,
  standard_cost            numeric(18,6),  -- supplier / distributor unit cost, in cost_currency
  cost_currency            char(3) NOT NULL DEFAULT 'USD',
  supplier_discount_pct    numeric(7,4) NOT NULL DEFAULT 0 CHECK (supplier_discount_pct >= 0 AND supplier_discount_pct < 100),
  lead_time_days           integer CHECK (lead_time_days >= 0),
  status                   text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_by               uuid REFERENCES users(id),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sku)
);
CREATE INDEX products_name_idx ON products (company_id, lower(name));

-- A BoM is one revision of a product's structure. Revisions go
-- draft → in_review (approval engine, document type 'bom') → approved →
-- released. Releasing a revision makes the previous released one obsolete,
-- so a product has at most one released BoM at a time. Released and
-- obsolete revisions are frozen; changes need a new revision.
CREATE TABLE boms (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  product_id       uuid NOT NULL REFERENCES products(id),
  revision         integer NOT NULL CHECK (revision >= 1),
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft', 'in_review', 'approved', 'released', 'obsolete')),
  base_quantity    numeric(18,4) NOT NULL DEFAULT 1 CHECK (base_quantity > 0),
  notes            text,
  change_summary   text,
  approval_round   integer NOT NULL DEFAULT 0,
  released_at      timestamptz,
  released_by      uuid REFERENCES users(id),
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, revision)
);
CREATE UNIQUE INDEX boms_one_released ON boms (product_id) WHERE status = 'released';

CREATE TABLE bom_lines (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bom_id                uuid NOT NULL REFERENCES boms(id) ON DELETE CASCADE,
  line_no               integer NOT NULL,
  component_product_id  uuid NOT NULL REFERENCES products(id),
  quantity              numeric(18,6) NOT NULL CHECK (quantity > 0),
  scrap_pct             numeric(7,4) NOT NULL DEFAULT 0 CHECK (scrap_pct >= 0 AND scrap_pct < 100),
  reference             text,           -- e.g. designator or position
  notes                 text,
  UNIQUE (bom_id, line_no)
);
CREATE INDEX bom_lines_component_idx ON bom_lines (component_product_id);

-- ---------------------------------------------------------------------------
-- Costing and quotation defaults (per company, edited in the app)
-- ---------------------------------------------------------------------------

CREATE TABLE sales_settings (
  company_id                 uuid PRIMARY KEY REFERENCES companies(id),
  -- Exchange rates to the company currency, e.g. {"USD": "3.685"}.
  fx_rates                   jsonb NOT NULL DEFAULT '{"USD": "3.685"}'::jsonb,
  default_cost_currency      char(3) NOT NULL DEFAULT 'USD',
  default_shipping_pct       numeric(7,4) NOT NULL DEFAULT 20,
  default_margin_pct         numeric(7,4) NOT NULL DEFAULT 52 CHECK (default_margin_pct < 100),
  min_margin_pct             numeric(7,4) NOT NULL DEFAULT 30 CHECK (min_margin_pct < 100),
  warranty_cost_pct_per_year numeric(7,4) NOT NULL DEFAULT 9,
  warranty_margin_pct        numeric(7,4) NOT NULL DEFAULT 15 CHECK (warranty_margin_pct < 100),
  validity_days              integer NOT NULL DEFAULT 30 CHECK (validity_days > 0),
  incoterms                  text,
  payment_terms              text,
  delivery_terms             text,
  warranty_terms             text,
  notes                      text,
  contact_email              text,
  updated_by                 uuid REFERENCES users(id),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Quotations
-- ---------------------------------------------------------------------------

-- One row per revision. All revisions of a quotation share `number`;
-- revision 0 is the first issue. Creating a revision copies the row with its
-- options, sections and lines, and marks the older one superseded.
CREATE TABLE quotations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  number             text NOT NULL,
  revision           integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  status             text NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'sent',
                                       'accepted', 'declined', 'superseded', 'cancelled')),
  customer_id        uuid NOT NULL REFERENCES customers(id),
  contact_id         uuid REFERENCES contacts(id),
  opportunity_id     uuid REFERENCES opportunities(id),
  project_name       text NOT NULL,
  project_reference  text,
  customer_reference text,          -- the customer's RFQ / tender reference
  quote_date         date NOT NULL DEFAULT CURRENT_DATE,
  validity_days      integer NOT NULL DEFAULT 30 CHECK (validity_days > 0),
  currency           char(3) NOT NULL DEFAULT 'AED',
  fx_rates           jsonb NOT NULL DEFAULT '{}'::jsonb,
  vat_rate           numeric(5,2) NOT NULL DEFAULT 5.00,
  incoterms          text,
  payment_terms      text,
  delivery_terms     text,
  warranty_terms     text,
  notes              text,          -- printed (client scope, exclusions)
  internal_notes     text,          -- never printed, not material
  contact_email      text,
  salesperson_id     uuid REFERENCES users(id),
  -- Highest option total before VAT; drives the approval thresholds.
  approval_amount    numeric(18,2),
  approval_round     integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  sent_at            timestamptz,
  sent_document_id   uuid REFERENCES documents(id),
  accepted_option_id uuid,
  declined_reason    text,
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number, revision)
);
CREATE INDEX quotations_customer_idx ON quotations (customer_id);
CREATE INDEX quotations_opportunity_idx ON quotations (opportunity_id);
CREATE INDEX quotations_status_idx ON quotations (company_id, status);
-- Only one live revision per quotation number.
CREATE UNIQUE INDEX quotations_one_live ON quotations (company_id, number)
  WHERE status NOT IN ('superseded', 'cancelled');

-- Alternatives offered to the customer (Option 1: P1.8 mm, Option 2: P1.5 mm).
-- The customer accepts one of them when the quotation becomes an order.
CREATE TABLE quotation_options (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quotation_id     uuid NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  sort             integer NOT NULL,
  name             text NOT NULL,
  description      text,
  price_basis      text NOT NULL DEFAULT 'delivered' CHECK (price_basis IN ('delivered', 'ex_works')),
  discount_pct     numeric(7,4) NOT NULL DEFAULT 0 CHECK (discount_pct >= 0 AND discount_pct < 100),
  discount_label   text,
  -- Totals computed by the costing engine on every save.
  cost_ex_works    numeric(18,2) NOT NULL DEFAULT 0,
  cost_delivered   numeric(18,2) NOT NULL DEFAULT 0,
  price_ex_works   numeric(18,2) NOT NULL DEFAULT 0,
  subtotal         numeric(18,2) NOT NULL DEFAULT 0,
  discount_amount  numeric(18,2) NOT NULL DEFAULT 0,
  net_total        numeric(18,2) NOT NULL DEFAULT 0,
  vat_amount       numeric(18,2) NOT NULL DEFAULT 0,
  grand_total      numeric(18,2) NOT NULL DEFAULT 0,
  margin_pct       numeric(9,4),
  UNIQUE (quotation_id, sort)
);
ALTER TABLE quotations
  ADD CONSTRAINT quotations_accepted_option_fk FOREIGN KEY (accepted_option_id) REFERENCES quotation_options(id);

-- A heading on the customer quotation ("FULL HD LED Video Wall") with its
-- configuration text. Lump-sum sections print one price for the section.
CREATE TABLE quotation_sections (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  option_id      uuid NOT NULL REFERENCES quotation_options(id) ON DELETE CASCADE,
  sort           integer NOT NULL,
  title          text NOT NULL,
  description    text,
  price_display  text NOT NULL DEFAULT 'lump_sum' CHECK (price_display IN ('lump_sum', 'itemized')),
  UNIQUE (option_id, sort)
);

CREATE TABLE quotation_lines (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  section_id             uuid NOT NULL REFERENCES quotation_sections(id) ON DELETE CASCADE,
  sort                   integer NOT NULL,
  product_id             uuid REFERENCES products(id),
  model                  text,
  description            text NOT NULL,
  client_reference       text,
  quantity               numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom                    text NOT NULL DEFAULT 'EA',
  -- 'hidden' lines (spare parts, consumables) are costed and charged but
  -- not printed; their price is part of the section total.
  print_mode             text NOT NULL DEFAULT 'show' CHECK (print_mode IN ('show', 'hidden')),
  -- Costing inputs (only users with sales.quotations.costing see these)
  cost_method            text NOT NULL DEFAULT 'manual' CHECK (cost_method IN ('manual', 'percent_of_cogs')),
  cost_percent           numeric(9,4),   -- percent_of_cogs: % of the option's ex-works COGS
  unit_cost              numeric(18,6) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  cost_currency          char(3) NOT NULL DEFAULT 'USD',
  supplier_discount_pct  numeric(7,4) NOT NULL DEFAULT 0 CHECK (supplier_discount_pct >= 0 AND supplier_discount_pct < 100),
  shipping_pct           numeric(7,4) NOT NULL DEFAULT 0 CHECK (shipping_pct >= 0),
  margin_pct             numeric(7,4) NOT NULL DEFAULT 0 CHECK (margin_pct < 100),
  unit_price_override    numeric(18,2) CHECK (unit_price_override >= 0),
  -- Computed by the costing engine (company currency)
  unit_cost_ex_works     numeric(18,6) NOT NULL DEFAULT 0,
  unit_cost_delivered    numeric(18,6) NOT NULL DEFAULT 0,
  unit_price             numeric(18,2) NOT NULL DEFAULT 0,
  line_cost              numeric(18,2) NOT NULL DEFAULT 0,
  line_total             numeric(18,2) NOT NULL DEFAULT 0,
  UNIQUE (section_id, sort)
);

-- ---------------------------------------------------------------------------
-- Sales orders
-- ---------------------------------------------------------------------------

CREATE TABLE sales_orders (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  number               text NOT NULL,
  status               text NOT NULL DEFAULT 'confirmed'
                       CHECK (status IN ('confirmed', 'in_progress', 'completed', 'cancelled')),
  customer_id          uuid NOT NULL REFERENCES customers(id),
  contact_id           uuid REFERENCES contacts(id),
  opportunity_id       uuid REFERENCES opportunities(id),
  quotation_id         uuid NOT NULL REFERENCES quotations(id),
  quotation_option_id  uuid NOT NULL REFERENCES quotation_options(id),
  quotation_number     text NOT NULL,
  quotation_revision   integer NOT NULL,
  -- Approval the price was accepted under (audit link back to the engine).
  approval_request_id  uuid REFERENCES approval_requests(id),
  project_name         text NOT NULL,
  project_reference    text,
  customer_po_number   text,
  customer_po_date     date,
  order_date           date NOT NULL DEFAULT CURRENT_DATE,
  requested_delivery   date,
  currency             char(3) NOT NULL DEFAULT 'AED',
  vat_rate             numeric(5,2) NOT NULL,
  incoterms            text,
  payment_terms        text,
  delivery_terms       text,
  warranty_terms       text,
  subtotal             numeric(18,2) NOT NULL,
  discount_amount      numeric(18,2) NOT NULL,
  net_total            numeric(18,2) NOT NULL,
  vat_amount           numeric(18,2) NOT NULL,
  grand_total          numeric(18,2) NOT NULL,
  cost_total           numeric(18,2) NOT NULL,
  notes                text,
  created_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
-- A quotation revision becomes at most one live order.
CREATE UNIQUE INDEX sales_orders_one_per_quotation ON sales_orders (quotation_id) WHERE status <> 'cancelled';

CREATE TABLE sales_order_lines (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sales_order_id  uuid NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  line_no         integer NOT NULL,
  section_title   text,
  product_id      uuid REFERENCES products(id),
  model           text,
  description     text NOT NULL,
  quantity        numeric(18,4) NOT NULL,
  uom             text NOT NULL,
  unit_price      numeric(18,2) NOT NULL,
  line_total      numeric(18,2) NOT NULL,
  unit_cost       numeric(18,6) NOT NULL,
  line_cost       numeric(18,2) NOT NULL,
  delivered_qty   numeric(18,4) NOT NULL DEFAULT 0,
  UNIQUE (sales_order_id, line_no)
);
