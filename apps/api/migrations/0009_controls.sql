-- Control pack (roadmap M4, M5).
--
-- Exchange rates: one rate per currency per day, entered by finance (or
-- loaded later from the Central Bank feed). Documents take the latest rate
-- on or before their date; quotation defaults stay as the fallback.
--
-- Credit control: a sales order is checked against the customer's credit
-- limit, credit hold and overdue invoices. When it fails, someone with
-- sales.credit.override (finance, CEO) records a one-off credit release for
-- that customer, up to an amount and for a few days, with a reason. The
-- next order within it uses the release. Sales cannot release their own
-- orders, so the check is maker-checker by design.

CREATE TABLE fx_rates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies (id),
  currency    char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  rate_date   date NOT NULL,
  rate        numeric(18, 8) NOT NULL CHECK (rate > 0),
  source      text NOT NULL DEFAULT 'manual',
  created_by  uuid REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, currency, rate_date)
);
CREATE INDEX fx_rates_lookup_idx ON fx_rates (company_id, currency, rate_date DESC);

CREATE TABLE credit_releases (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies (id),
  customer_id     uuid NOT NULL REFERENCES customers (id),
  max_amount      numeric(18, 2) NOT NULL CHECK (max_amount > 0),
  reason          text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  expires_at      timestamptz NOT NULL,
  released_by     uuid NOT NULL REFERENCES users (id),
  released_at     timestamptz NOT NULL DEFAULT now(),
  used_by_order   uuid,
  used_at         timestamptz,
  revoked_at      timestamptz
);
CREATE INDEX credit_releases_open_idx ON credit_releases (company_id, customer_id)
  WHERE used_at IS NULL AND revoked_at IS NULL;

ALTER TABLE sales_orders
  ADD COLUMN credit_release_id uuid REFERENCES credit_releases (id);

ALTER TABLE customers
  ADD COLUMN credit_overdue_days integer CHECK (credit_overdue_days BETWEEN 0 AND 365);
