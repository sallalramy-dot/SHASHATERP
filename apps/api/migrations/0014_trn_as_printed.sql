-- A TRN that is not a valid UAE TRN (15 digits) is still kept, exactly as it
-- was printed or typed, with the reason it was not accepted. The valid TRN
-- column keeps its format check; these two say what is on file for review.
ALTER TABLE customers
  ADD COLUMN vat_trn_as_printed text CHECK (vat_trn_as_printed IS NULL OR length(vat_trn_as_printed) BETWEEN 1 AND 40),
  ADD COLUMN vat_trn_issue text CHECK (vat_trn_issue IS NULL OR length(vat_trn_issue) <= 300);
ALTER TABLE suppliers
  ADD COLUMN vat_trn_as_printed text CHECK (vat_trn_as_printed IS NULL OR length(vat_trn_as_printed) BETWEEN 1 AND 40),
  ADD COLUMN vat_trn_issue text CHECK (vat_trn_issue IS NULL OR length(vat_trn_issue) <= 300);
