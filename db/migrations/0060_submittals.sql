-- 0060_submittals.sql
-- Submittals on a job (owner, 2026-12-10: "once the bid is approved, all subcontractors submit a submittal package
-- for their awarded scope, calling out every section of their scope: type of items, brand names, sizes; large jobs
-- can have 100+ pages"). Each submittal is one item of a sub's scope (a spec section and title, and what it must
-- meet), numbered within the job. The sub uploads a package (a PDF) on their private job link (rfi_links, 0059, now
-- the sub's one link for a job: RFIs and submittals), or the company uploads it for them. Every upload is a new
-- revision (Rev 0, 1, ...) and every revision is kept with its decision: approved, approved as noted, revise and
-- resubmit, or rejected. The company may send a revision to the architect or engineer, who reviews it on a private
-- link; their decision comes back to be accepted. The reader can check a package against the requirements.
-- Read and written by src/services/submittals.js through /api/projects/:id/submittals, /api/submittals/*,
-- /api/public/submittal/* and /api/public/rfi-ask/:token/submittals* (src/app.js); shown on a job's Submittals tab,
-- the sub's job page and the reviewer's page (public/app.js).
--
-- Packages are stored as files (the FILES bucket, key in storage_key), never in the database; at most 25 MB each.
-- Security: like RFIs (0059), projects.edit (owner, office, PMs); crew and outside collaborators see none. Only a
-- scrambled copy of the reviewer's link secret is stored.

CREATE TABLE submittals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  number integer NOT NULL CHECK (number BETWEEN 1 AND 9999),
  -- The spec section as the project manual numbers it ("08 71 00"), and what the item is ("Door hardware").
  spec_section text NOT NULL DEFAULT '' CHECK (length(spec_section) <= 40),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  -- What the package must meet (brands, models, sizes, finishes), as the company types or pastes it from the
  -- spec. The reader checks a package against this.
  requirements text NOT NULL DEFAULT '' CHECK (length(requirements) <= 6000),
  sub_id uuid,
  from_name text NOT NULL DEFAULT '' CHECK (length(from_name) <= 120),
  due_on date,
  -- requested: waiting for the sub's package; submitted: a revision is in for the company; with_reviewer: sent to
  -- the architect or engineer; reviewed: their decision is back, to accept; then the decision itself.
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'submitted', 'with_reviewer', 'reviewed', 'approved', 'approved_as_noted', 'revise_resubmit', 'rejected')),
  reviewer_name text NOT NULL DEFAULT '' CHECK (length(reviewer_name) <= 120),
  reviewer_email text NOT NULL DEFAULT '' CHECK (length(reviewer_email) <= 254),
  reviewer_token_hash text UNIQUE,
  reviewer_expires_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, number),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, sub_id) REFERENCES subs (company_id, id)
);
CREATE INDEX submittals_project_idx ON submittals (project_id);

CREATE TABLE submittal_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  submittal_id uuid NOT NULL,
  rev integer NOT NULL CHECK (rev BETWEEN 0 AND 99),
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 26214400),
  storage_key text NOT NULL,
  -- The sub's note with the package, and who uploaded it.
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  submitted_by text NOT NULL CHECK (submitted_by IN ('sub', 'us')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  decision text CHECK (decision IN ('approved', 'approved_as_noted', 'revise_resubmit', 'rejected')),
  decision_notes text NOT NULL DEFAULT '' CHECK (length(decision_notes) <= 4000),
  decided_by text NOT NULL DEFAULT '' CHECK (length(decided_by) <= 120),
  decided_at timestamptz,
  -- The architect's or engineer's review, before the company accepts it.
  reviewer_decision text CHECK (reviewer_decision IN ('approved', 'approved_as_noted', 'revise_resubmit', 'rejected')),
  reviewer_notes text NOT NULL DEFAULT '' CHECK (length(reviewer_notes) <= 4000),
  reviewer_by text NOT NULL DEFAULT '' CHECK (length(reviewer_by) <= 120),
  reviewer_at timestamptz,
  -- The reader's check against the requirements: { summary, items: [{ requirement, status, found, page }] }.
  ai_check jsonb,
  ai_checked_at timestamptz,
  UNIQUE (submittal_id, rev),
  FOREIGN KEY (company_id, submittal_id) REFERENCES submittals (company_id, id) ON DELETE CASCADE
);

ALTER TABLE submittals ENABLE ROW LEVEL SECURITY;
ALTER TABLE submittal_revisions ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON submittals, submittal_revisions TO groundup_app;
CREATE POLICY submittals_all ON submittals FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = submittals.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = submittals.project_id));
CREATE POLICY submittal_revisions_all ON submittal_revisions FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM submittals s WHERE s.id = submittal_revisions.submittal_id))
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM submittals s WHERE s.id = submittal_revisions.submittal_id));
