-- A quote line made at go-live to carry a quoted price until its items are
-- known is flagged as such instead of saying so in its description (Rami,
-- 2026-12-05: no line should read "as quoted before the ERP").
ALTER TABLE quotation_lines ADD COLUMN stand_in boolean NOT NULL DEFAULT false;
ALTER TABLE sales_order_lines ADD COLUMN stand_in boolean NOT NULL DEFAULT false;

UPDATE quotation_lines
SET stand_in = true,
    description = btrim(replace(description, '(as quoted before the ERP; details in the archived quote)', ''))
WHERE description LIKE '%as quoted before the ERP%';

UPDATE sales_order_lines
SET stand_in = true,
    description = btrim(replace(description, '(as quoted before the ERP; details in the archived quote)', ''))
WHERE description LIKE '%as quoted before the ERP%';
