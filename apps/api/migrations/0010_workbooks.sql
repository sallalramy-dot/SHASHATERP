-- Workbooks: free-form spreadsheets with formulas, attached to a record
-- (a quotation, opportunity, project or customer). Cells hold what a person
-- typed; values are calculated by the shared formula engine in the browser
-- and can be calculated on the server the same way. `version` guards against
-- two people overwriting each other's changes.

CREATE TABLE workbooks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies (id),
  entity_type  text NOT NULL CHECK (entity_type IN ('quotation', 'opportunity', 'project', 'customer')),
  entity_id    uuid NOT NULL,
  title        text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  data         jsonb NOT NULL DEFAULT '{"cells": {}}',
  version      integer NOT NULL DEFAULT 1,
  created_by   uuid NOT NULL REFERENCES users (id),
  updated_by   uuid NOT NULL REFERENCES users (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE INDEX workbooks_entity_idx ON workbooks (company_id, entity_type, entity_id) WHERE deleted_at IS NULL;
