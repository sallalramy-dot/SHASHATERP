-- Which quote options took their items from the archived quote PDF (not a
-- costing workbook), and with which reading of it, so a better reading can
-- replace an earlier one until a person has checked the lines.
ALTER TABLE quotation_options ADD COLUMN pdf_read smallint;
