-- Saved list views: a person's filters, columns, sorting and grouping for a
-- list (quotations, customers, ...), kept by name. A view can be shared with
-- everyone in the company. A view stores only how a list is shown, never
-- data, and every list still checks the reader's permissions.

CREATE TABLE saved_views (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies (id),
  list_key    text NOT NULL CHECK (list_key ~ '^[a-z0-9-]{1,60}$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  state       jsonb NOT NULL,
  shared      boolean NOT NULL DEFAULT false,
  owner_id    uuid NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX saved_views_list_idx ON saved_views (company_id, list_key);
CREATE UNIQUE INDEX saved_views_name_idx ON saved_views (company_id, list_key, owner_id, lower(name));
