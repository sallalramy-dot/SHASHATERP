-- Governance adjustments after the Phase 5 review.
--
-- Supplier bank details: a change is held as "pending verification" until a
-- second person (finance) confirms it, typically by calling the supplier on
-- a number already on file. Supplier payments are refused while a change is
-- pending, so a fraudulent change cannot be paid out by whoever made it.
ALTER TABLE suppliers
  ADD COLUMN bank_changed_at  timestamptz,
  ADD COLUMN bank_changed_by  uuid REFERENCES users (id),
  ADD COLUMN bank_verified_at timestamptz,
  ADD COLUMN bank_verified_by uuid REFERENCES users (id),
  ADD COLUMN bank_verify_note text CHECK (bank_verify_note IS NULL OR length(bank_verify_note) <= 500);

-- Accountants no longer pay: payments move to the new treasury role (seeded),
-- so booking a bill and paying it are in different hands (SOD-P2P-03).
DELETE FROM role_permissions
WHERE role_id IN (SELECT id FROM roles WHERE code = 'accountant' AND is_system)
  AND permission_code = 'finance.payments.manage';
