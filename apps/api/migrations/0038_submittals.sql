-- Submittal register and drawing approval before production
-- (PRJ-4, MFG-4; development plan of 2026-12-13).
--
-- PRJ-4  Each project keeps a register of what is sent to the customer or
--        consultant for approval (shop drawings, technical submittals,
--        samples, method statements …): number, revision, dates and the
--        customer's answer (A approved, B approved as noted, C revise and
--        resubmit, D rejected). A resubmission keeps the number with the
--        next revision. Stage 2 (Engineering / submittals) is done when the
--        shop drawings are approved.
-- MFG-4  A production order for a project is released only once the
--        project's shop drawings (those of its product, when named) are
--        approved, unless the project manager records that the project needs
--        no drawing approval, with the reason.
--
-- Projects already past stage 2 got their drawings approved outside the ERP:
-- they are marked as not needing the register, so nothing in progress stops.

CREATE TABLE project_submittals (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  project_id            uuid NOT NULL REFERENCES projects(id),
  number                text NOT NULL,
  revision              integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  kind                  text NOT NULL
                        CHECK (kind IN ('shop_drawing', 'technical', 'sample', 'method_statement',
                                        'as_built', 'other')),
  title                 text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  -- The product a shop drawing covers, when it covers one (production checks it).
  product_id            uuid REFERENCES products(id),
  status                text NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'submitted', 'approved', 'approved_as_noted',
                                          'revise_resubmit', 'rejected', 'withdrawn')),
  submitted_on          date,
  due_on                date,
  submitted_by          uuid REFERENCES users(id),
  -- The file sent (filed on the submittal).
  document_id           uuid REFERENCES documents(id),
  responded_on          date,
  -- Who answered for the customer or consultant.
  response_by           text,
  -- Their comments (or why it was withdrawn).
  response_note         text,
  -- The reply on file: stamped drawing, letter or email.
  response_document_id  uuid REFERENCES documents(id),
  recorded_by           uuid REFERENCES users(id),
  -- The project manager was told the reply is overdue (daily job, once).
  overdue_notified_at   timestamptz,
  notes                 text,
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number, revision),
  CHECK (responded_on IS NULL OR submitted_on IS NULL OR responded_on >= submitted_on)
);
CREATE INDEX project_submittals_project_idx ON project_submittals (project_id, number, revision);

ALTER TABLE projects
  ADD COLUMN drawings_required  boolean NOT NULL DEFAULT true,
  ADD COLUMN drawings_note      text,
  ADD COLUMN drawings_set_by    uuid REFERENCES users(id),
  ADD COLUMN drawings_set_at    timestamptz,
  ADD CONSTRAINT projects_drawings_note_chk
      CHECK (drawings_required OR length(btrim(coalesce(drawings_note, ''))) >= 10);

UPDATE projects
   SET drawings_required = false,
       drawings_note = 'Past engineering (stage ' || stage || ') before the submittal register existed',
       drawings_set_at = now()
 WHERE stage >= 3;

-- Customer-facing numbering SHA-SUB-YY-DEAL-NNN (docs/standards.md §1).
INSERT INTO document_sequences (company_id, document_type, prefix, padding, reset_yearly, show_year, year_digits)
SELECT id, 'submittal', 'SHA-SUB', 3, true, true, 2 FROM companies
ON CONFLICT (company_id, document_type) DO NOTHING;

INSERT INTO permissions (code, description) VALUES
  ('projects.submittals.manage',
   'Keep the submittal register: drawings and documents sent to the customer and their replies')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
  FROM roles r
 CROSS JOIN (VALUES ('projects.submittals.manage'), ('projects.read')) AS p(code)
 WHERE r.code IN ('system_admin', 'project_manager', 'engineer', 'ops_director')
ON CONFLICT DO NOTHING;
