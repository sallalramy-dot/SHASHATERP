-- Foundations for preparing offers faster (and, later, with an assistant):
--
-- requirements: what the customer needs for an opportunity, as structured
--   data (scope, site, environment, deadline, budget, items with sizes and
--   specs). A person confirms it; anything an assistant drafts stays a draft
--   until a person confirms it.
-- proposal_templates: technical and commercial proposal texts with
--   {{placeholders}} filled from a quotation (selling prices only).

CREATE TABLE requirements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies (id),
  opportunity_id  uuid NOT NULL UNIQUE REFERENCES opportunities (id),
  data            jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  source          text NOT NULL DEFAULT 'person' CHECK (source IN ('person', 'assistant')),
  version         integer NOT NULL DEFAULT 1,
  confirmed_by    uuid REFERENCES users (id),
  confirmed_at    timestamptz,
  updated_by      uuid NOT NULL REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE proposal_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies (id),
  kind        text NOT NULL CHECK (kind IN ('technical', 'commercial')),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  body        text NOT NULL CHECK (length(body) <= 100000),
  is_active   boolean NOT NULL DEFAULT true,
  updated_by  uuid NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX proposal_templates_name_idx ON proposal_templates (company_id, lower(name));
