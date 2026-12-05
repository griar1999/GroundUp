-- 0034_monday_files.sql
-- Files brought over from Monday.com (src/services/monday.js). Importing a
-- board lists every file on its items here; they are then fetched a few at a
-- time and stored in the job's folders (files, 0026). One row per Monday file,
-- so importing again never brings the same file twice.
--   file_id   the Metivo file it became; NULL while it is still waiting
--   problem   why it could not be kept (too large, a type Metivo does not
--             keep, gone from Monday); never a link or a response body
-- Only owner and office (settings.manage) run the import and see this list.
-- Monday's download links last an hour, so they are never stored: only the
-- file's id in Monday is, and a fresh link is asked for when it is fetched.

CREATE TABLE monday_files (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  asset_id text NOT NULL CHECK (asset_id ~ '^[0-9]{1,20}$'),
  project_id uuid NOT NULL,
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  folder text NOT NULL CHECK (folder IN ('plans', 'permits', 'photos', 'bids', 'contracts', 'other')),
  file_id uuid REFERENCES files(id) ON DELETE SET NULL,
  problem text CHECK (length(problem) <= 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, asset_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX monday_files_waiting_idx ON monday_files (company_id) WHERE file_id IS NULL AND problem IS NULL;

GRANT SELECT, INSERT, UPDATE ON monday_files TO groundup_app;
ALTER TABLE monday_files ENABLE ROW LEVEL SECURITY;
CREATE POLICY monday_files_all ON monday_files FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'))
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage'));

-- Word documents (contracts and forms are often kept as Word) may now be kept
-- in job and client folders. They are always sent as a download, never shown
-- in the browser (INLINE_TYPES in src/services/attachments.js).
ALTER TABLE files DROP CONSTRAINT files_mime_check;
ALTER TABLE files ADD CONSTRAINT files_mime_check CHECK (mime IN ('application/pdf', 'image/jpeg', 'image/png',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel', 'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/msword'));
