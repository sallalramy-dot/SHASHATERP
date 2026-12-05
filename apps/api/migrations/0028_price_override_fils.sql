-- A unit price typed or read in (a quote PDF prints a line's total, not its
-- unit price) is kept to four places, so the line total comes out as printed:
-- 156,829.92 for 9 units is 17,425.5467 each, not 17,425.55 (156,829.95).
ALTER TABLE quotation_lines ALTER COLUMN unit_price_override TYPE numeric(18,4);
