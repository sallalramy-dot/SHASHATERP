-- Migrated quotes carry their real lines (Rami, 2026-12-05). A quote whose
-- workbook does not give the quoted price to the dirham still takes the
-- lines of its closest tab; the quoted price stays, the gap shows as a
-- discount or an adjustment line, and the quote is flagged for a person to
-- check against the archived quote until they mark it checked.
ALTER TABLE quotations
  ADD COLUMN lines_review     text,
  ADD COLUMN lines_checked_by uuid REFERENCES users(id),
  ADD COLUMN lines_checked_at timestamptz;
CREATE INDEX quotations_lines_review_idx ON quotations (company_id)
  WHERE lines_review IS NOT NULL AND lines_checked_at IS NULL;
