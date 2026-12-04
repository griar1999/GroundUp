-- 0026_files.sql
-- Folders of files on a job (plans, permits, site photos, bids, contracts,
-- other) and on a client (W-9, lien notices, other). Read and written by
-- src/services/files.js through /api/projects/:id/files, /api/clients/:id/files
-- and /api/files/:id in src/app.js; shown on the Files card of a job and of a
-- client's profile (public/app.js). The bytes are in object storage
-- (src/services/storage.js); this table holds the rest.
--
-- Who may do what, enforced here as well as in the service:
--   * Plans, permits and site photos are for everyone on the job: anyone who
--     can see the job (crew and outside collaborators within their job
--     scope) can see them and add to them.
--   * "Other" on a job is for the people who run jobs (projects.edit).
--   * Bids and contracts say what work costs: money people only.
--   * A client's files (W-9, lien notices) are money paperwork: money people only.
--   * Removing is never open to crew: it needs projects.edit for the open
--     folders and financials.edit for the money ones. Crew add, never delete.
--
-- (files_open/files_money keep the folder lists in one place for the policies.)

CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- Exactly one of these says where the file is kept.
  project_id uuid,
  client_id uuid,
  folder text NOT NULL,
  file_name text NOT NULL CHECK (length(btrim(file_name)) BETWEEN 1 AND 200),
  -- Decided by the server from the file's first bytes, never taken from the browser.
  mime text NOT NULL CHECK (mime IN ('application/pdf', 'image/jpeg', 'image/png', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel', 'text/csv')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 26214400),
  storage_key text NOT NULL CHECK (length(storage_key) <= 200),
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(project_id, client_id) = 1),
  CHECK ((project_id IS NOT NULL AND folder IN ('plans', 'permits', 'photos', 'bids', 'contracts', 'other'))
      OR (client_id IS NOT NULL AND folder IN ('w9', 'lien', 'other'))),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, client_id) REFERENCES clients (company_id, id) ON DELETE CASCADE
);
CREATE INDEX files_project_idx ON files (project_id);
CREATE INDEX files_client_idx ON files (client_id);

ALTER TABLE files ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON files TO groundup_app;

-- The job must be one this person can see: the subquery is itself filtered
-- by the projects policy, which applies a crew member's or guest's job scope.
CREATE POLICY files_select ON files FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.view')
    WHEN folder IN ('plans', 'permits', 'photos') THEN app_can('projects.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = files.project_id)
    WHEN folder = 'other' THEN app_can('projects.edit')
    ELSE app_can('financials.view') END);
CREATE POLICY files_insert ON files FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND uploaded_by = app_user_id() AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.edit')
    WHEN folder IN ('plans', 'permits', 'photos') THEN app_can('projects.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = files.project_id)
    WHEN folder = 'other' THEN app_can('projects.edit')
    ELSE app_can('financials.edit') END);
CREATE POLICY files_delete ON files FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.edit')
    WHEN folder IN ('plans', 'permits', 'photos', 'other') THEN app_can('projects.edit')
    ELSE app_can('financials.edit') END);
