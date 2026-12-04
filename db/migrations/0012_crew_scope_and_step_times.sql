-- 0012_crew_scope_and_step_times.sql
-- Three things for the crew's "My work" screen:
--
--   1. Job scope per crew member. When a company adds a crew member it
--      chooses whether that person sees every job or only the jobs they are
--      assigned to (memberships.job_scope, carried on the invitation until it
--      is accepted). Assignments live in project_assignments.
--   2. A time of day on schedule steps (project_tasks.due_time), so a
--      delivery reads "Dec 4 · 7:00 AM". Like the date, it is wall-clock time
--      at the job site with no time zone, so it never shifts for a reader
--      somewhere else.
--   3. A phone number for the client's project manager (projects.client_pm_phone)
--      so crew can call the site contact in one tap.
--
-- Read and written by src/services/members.js (scope), src/services/projects.js
-- (assignments, times, phone); the scope reaches the database through
-- app.job_scope, set per request by src/db/tenant.js.
--
-- Security: the scope is enforced here, not only in the screens. A crew member
-- whose scope is 'assigned' cannot read a job, or any of its steps, unless a
-- row in project_assignments names them, whatever query is run. The setting
-- is compared with 'all' exactly, so a missing or unexpected value hides jobs
-- rather than showing them.

ALTER TABLE memberships ADD COLUMN job_scope text NOT NULL DEFAULT 'all' CHECK (job_scope IN ('all', 'assigned'));
ALTER TABLE invitations ADD COLUMN job_scope text NOT NULL DEFAULT 'all' CHECK (job_scope IN ('all', 'assigned'));

CREATE FUNCTION app_sees_all_jobs() RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT coalesce(current_setting('app.job_scope', true), '') = 'all' $$;

CREATE TABLE project_assignments (
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  -- Only a member of the same company can be put on a job; removing the
  -- person from the company takes them off its jobs.
  FOREIGN KEY (company_id, user_id) REFERENCES memberships (company_id, user_id) ON DELETE CASCADE
);
CREATE INDEX project_assignments_user_idx ON project_assignments (user_id);

ALTER TABLE project_assignments ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON project_assignments TO groundup_app;
-- Everyone in the company can see who is on a job (names on the job page);
-- a person limited to their own jobs sees only their own assignments.
CREATE POLICY project_assignments_select ON project_assignments FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.view') AND (app_sees_all_jobs() OR user_id = app_user_id()));
CREATE POLICY project_assignments_insert ON project_assignments FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY project_assignments_delete ON project_assignments FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit'));

-- Jobs: as before, plus the scope.
DROP POLICY projects_select ON projects;
CREATE POLICY projects_select ON projects FOR SELECT TO groundup_app
  USING (
    company_id = app_company_id() AND app_can('projects.view')
    AND (app_sees_all_jobs() OR EXISTS (SELECT 1 FROM project_assignments a WHERE a.project_id = projects.id AND a.user_id = app_user_id()))
  );

-- Steps follow their job: the subquery is itself filtered by projects_select.
DROP POLICY project_tasks_select ON project_tasks;
CREATE POLICY project_tasks_select ON project_tasks FOR SELECT TO groundup_app
  USING (
    company_id = app_company_id() AND app_can('projects.view')
    AND (app_sees_all_jobs() OR EXISTS (SELECT 1 FROM projects p WHERE p.id = project_tasks.project_id))
  );

ALTER TABLE project_tasks ADD COLUMN due_time time;
-- A time only means something on a day.
ALTER TABLE project_tasks ADD CONSTRAINT project_tasks_time_needs_date CHECK (due_time IS NULL OR due_date IS NOT NULL);

ALTER TABLE projects ADD COLUMN client_pm_phone text NOT NULL DEFAULT '' CHECK (length(client_pm_phone) <= 40);
