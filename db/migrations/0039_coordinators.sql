-- 0039_coordinators.sql
-- Project coordinators: people who sit between the company, the client and
-- other vendors on a job without working for the client (for example a
-- franchise head office's coordinator on a franchisee's store). One
-- coordinator usually has many jobs, so they are records of their own and a
-- job points at one with projects.coordinator_id.
-- Read and written by src/services/coordinators.js through /api/coordinators
-- in src/app.js; shown on the job form, the Job tab and the Coordinators
-- screens (public/app.js).
--
-- Who may see and change coordinators: the people who run jobs
-- (projects.edit), the same rule as clients (0024). No money is stored here.

CREATE TABLE coordinators (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  -- Who they work for, e.g. the franchise head office.
  organization text NOT NULL DEFAULT '' CHECK (length(organization) <= 120),
  phone text NOT NULL DEFAULT '' CHECK (length(phone) <= 40),
  email text NOT NULL DEFAULT '' CHECK (length(email) <= 200),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX coordinators_name_key ON coordinators (company_id, lower(btrim(name)));

ALTER TABLE projects
  ADD COLUMN coordinator_id uuid,
  ADD FOREIGN KEY (company_id, coordinator_id) REFERENCES coordinators (company_id, id) ON DELETE SET NULL (coordinator_id);
CREATE INDEX projects_coordinator_idx ON projects (coordinator_id);

ALTER TABLE coordinators ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON coordinators TO groundup_app;

CREATE POLICY coordinators_select ON coordinators FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY coordinators_insert ON coordinators FOR INSERT TO groundup_app WITH CHECK (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY coordinators_update ON coordinators FOR UPDATE TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit')) WITH CHECK (company_id = app_company_id());
CREATE POLICY coordinators_delete ON coordinators FOR DELETE TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit'));
