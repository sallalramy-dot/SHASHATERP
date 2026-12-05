-- Proposal content for the "Signature" document design (2026-12-05): a short
-- summary per quotation, key figures and a "recommended" mark per option,
-- and company-wide "Why SHASHAT" points and reference projects printed on
-- every quotation's summary page.
ALTER TABLE quotations ADD COLUMN summary text;
ALTER TABLE quotation_options ADD COLUMN recommended boolean NOT NULL DEFAULT false;
ALTER TABLE quotation_options ADD COLUMN highlights text;
ALTER TABLE sales_settings ADD COLUMN proposal_why_us text;
ALTER TABLE sales_settings ADD COLUMN proposal_references text;
