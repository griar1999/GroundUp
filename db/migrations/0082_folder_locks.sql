-- 0082_folder_locks.sql
-- Locked folders on a job's Files tab (owner, 2026-12-22: "if locked, only owners and office manager can see those
-- folders, crew, Foreman or any other role cannot see those folder"). src/services/jobfiles.js:
--   * job_folder_locks: one row per locked sub-folder of a job's linked Dropbox folder, by its path inside that folder
--     ("Contract & Bid", "Permits/Inspections"), kept lower-case so a change of capitals in Dropbox keeps the lock.
--     A lock covers the folder's sub-folders too.
--   * files.locked: true for a job file that sits in a locked folder (by its dropbox_path). Set only by the server as
--     the system (jobfiles.relock) whenever locks, links, imports or moves change, so the browser can never unlock a
--     file by itself.
-- Who: only the owner and office roles (app_role(), not a permission) see locked files and the locks themselves, and
-- only they may lock or unlock. Project managers, foremen, crew and guests do not: the owner chose roles, not rights,
-- because a PM has every job permission.

CREATE TABLE job_folder_locks (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  folder text NOT NULL CHECK (length(folder) BETWEEN 1 AND 500 AND folder = lower(folder)),
  locked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  locked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, folder)
);
ALTER TABLE job_folder_locks ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON job_folder_locks TO groundup_app;
CREATE POLICY job_folder_locks_all ON job_folder_locks FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_role() IN ('owner', 'office'))
  WITH CHECK (company_id = app_company_id() AND app_role() IN ('owner', 'office'));

ALTER TABLE files ADD COLUMN locked boolean NOT NULL DEFAULT false;

-- The files rules of 0052, each with "a locked file only for owner and office" added.
DROP POLICY files_select ON files;
DROP POLICY files_delete ON files;
DROP POLICY files_update ON files;
CREATE POLICY files_select ON files FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND (NOT locked OR app_role() IN ('owner', 'office')) AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.view')
    WHEN access = 'job' THEN app_can('projects.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = files.project_id)
    WHEN access = 'office' THEN app_can('projects.edit')
    ELSE app_can('financials.view') END);
CREATE POLICY files_delete ON files FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND (NOT locked OR app_role() IN ('owner', 'office')) AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.edit')
    WHEN access IN ('job', 'office') THEN app_can('projects.edit')
    ELSE app_can('financials.edit') END);
CREATE POLICY files_update ON files FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND project_id IS NOT NULL AND (NOT locked OR app_role() IN ('owner', 'office')) AND app_can('projects.edit') AND (access <> 'money' OR app_can('financials.edit')))
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit') AND (access <> 'money' OR app_can('financials.edit')));
