-- Rami set SHASHAT's default selling margin to 50% on every line
-- (2026-12-01), replacing the 52% taken from the QT-571 sheet. The warranty
-- margin (15%) and the minimum margin (30%) are unchanged. Only companies
-- still on the old default are moved, so a value an administrator changed
-- by hand is kept. Quotations already created keep their own margins.
ALTER TABLE sales_settings ALTER COLUMN default_margin_pct SET DEFAULT 50;

UPDATE sales_settings
   SET default_margin_pct = 50, updated_at = now()
 WHERE default_margin_pct = 52;
