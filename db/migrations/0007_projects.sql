-- 0007_projects.sql
-- The job board: one row per job (projects) and its checklist items
-- (project_tasks, the "subitems" of the old Monday.com board). Read and
-- written by src/services/projects.js through /api/projects in src/app.js;
-- shown by the Jobs screens in public/app.js.
--
-- The board is grouped by phase. Phases are the company's own labels
-- (status_options with kind = 'phase'), so no contractor's workflow is
-- hardcoded here.
--
-- No money in these tables on purpose. Contract amounts and payment status
-- are owner-only (financials.view) and will live in their own table with its
-- own policy, so "can see the job" never implies "can see the money".
--
-- Security model, same as 0001:
--   * Both tables carry company_id and row-level security.
--   * Seeing jobs needs projects.view (everyone, crew included); changing them
--     needs projects.edit (owner, office, PM, or a person an owner granted it).
--   * The foreign keys include company_id. Foreign-key checks ignore row-level
--     security, so without this a job could be pointed at another company's
--     phase label, or a task at another company's job.
--   * Jobs are never deleted by the application (no DELETE grant): they are
--     archived, so history and future cost records keep their job.

ALTER TABLE status_options ADD CONSTRAINT status_options_company_id_key UNIQUE (company_id, id);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- The company's own job number, as they write it ("24-017"). Optional, but
  -- when given it must be unique in the company because email filing and
  -- costs will later be matched to a job by this number.
  job_number text NOT NULL DEFAULT '' CHECK (length(job_number) <= 30),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  client_name text NOT NULL DEFAULT '' CHECK (length(client_name) <= 120),
  address text NOT NULL DEFAULT '' CHECK (length(address) <= 200),
  phase_id uuid,
  -- Calendar dates with no time of day: a job starts "on March 3rd" wherever
  -- the person reading it is, so these must never shift with a time zone.
  start_date date,
  end_date date,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 4000),
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date),
  -- Deleting a phase label leaves its jobs in place with no phase.
  FOREIGN KEY (company_id, phase_id) REFERENCES status_options (company_id, id) ON DELETE SET NULL (phase_id)
);
CREATE INDEX projects_company_idx ON projects (company_id, archived_at);
CREATE UNIQUE INDEX projects_job_number_key ON projects (company_id, lower(job_number)) WHERE job_number <> '';

CREATE TABLE project_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  is_done boolean NOT NULL DEFAULT false,
  due_date date,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX project_tasks_project_idx ON project_tasks (project_id, sort_order);

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_tasks ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE ON projects TO groundup_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON project_tasks TO groundup_app;

CREATE POLICY projects_select ON projects FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.view'));
CREATE POLICY projects_insert ON projects FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY projects_update ON projects FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit'))
  WITH CHECK (company_id = app_company_id());

CREATE POLICY project_tasks_select ON project_tasks FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.view'));
CREATE POLICY project_tasks_insert ON project_tasks FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY project_tasks_update ON project_tasks FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY project_tasks_delete ON project_tasks FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit'));
