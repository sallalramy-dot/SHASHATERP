-- Comments on records (quotations, orders, customers, ...), with @mentions.
-- Together with the audit trail they make each record's timeline. A comment
-- is visible to whoever may read the record; only its author can delete it.

CREATE TABLE record_comments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies (id),
  entity_type  text NOT NULL CHECK (entity_type ~ '^[a-z_]{1,40}$'),
  entity_id    uuid NOT NULL,
  author_id    uuid NOT NULL REFERENCES users (id),
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  mentions     uuid[] NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
CREATE INDEX record_comments_entity_idx ON record_comments (company_id, entity_type, entity_id, created_at DESC);
