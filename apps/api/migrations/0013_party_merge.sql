-- Merging duplicate customers (or suppliers) created by the data migration.
-- The legacy archive stays read-only except for one thing: while a merge runs
-- (setting shashat.relink_party = 'on' in its transaction), a row may be moved
-- to the surviving customer or supplier. Nothing else about it may change.
CREATE OR REPLACE FUNCTION legacy_documents_block_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND current_setting('shashat.relink_party', true) = 'on'
     AND (to_jsonb(NEW) - 'customer_id' - 'supplier_id') = (to_jsonb(OLD) - 'customer_id' - 'supplier_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'legacy_documents is read-only (% is not allowed)', TG_OP;
END;
$$;
