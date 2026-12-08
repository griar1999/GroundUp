-- 0052_file_labels.sql
-- Labels on a job's files, in place of fixed folders: each company keeps its own list (name, colour, and who
-- may see files with it), and a file can carry several. Read and written by src/services/files.js through
-- /api/file-labels, /api/files/:id/labels and the existing file routes in src/app.js; shown on a job's Files tab
-- and in Settings > File labels (public/app.js).
--
-- Who sees a job file now follows files.access, set by the server from the file's labels (the strictest wins):
--   job    everyone who can see the job, crew and outside collaborators within their job scope (was: plans,
--          permits, site photos)
--   office people who run jobs, projects.edit (was: other)
--   money  people with money rights (was: bids, contracts)
-- The policies below are those of 0026 with "folder IN (...)" replaced by the access level; client files keep
-- their folders (W-9, lien notices) and are unchanged. files.folder stays for job files as a plain record of the
-- old folder (Dropbox copies and Monday imports still name it) and no longer decides access.

ALTER TABLE files ADD COLUMN access text CHECK (access IN ('job', 'office', 'money'));
UPDATE files SET access = CASE WHEN folder IN ('plans', 'permits', 'photos') THEN 'job' WHEN folder = 'other' THEN 'office' ELSE 'money' END
 WHERE project_id IS NOT NULL;
ALTER TABLE files ADD CONSTRAINT files_access_job CHECK ((project_id IS NULL) = (access IS NULL));

CREATE TABLE file_labels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  -- One of the palette's colours, as #rrggbb (the screens draw the tag from it).
  color text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  access text NOT NULL DEFAULT 'job' CHECK (access IN ('job', 'office', 'money')),
  -- The fixed folder this label replaced, if any: new files given this label are recorded under that folder.
  legacy_folder text CHECK (legacy_folder IN ('plans', 'permits', 'photos', 'bids', 'contracts', 'other')),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX file_labels_name_idx ON file_labels (company_id, lower(btrim(name)));

CREATE TABLE file_label_links (
  company_id uuid NOT NULL,
  file_id uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  label_id uuid NOT NULL,
  PRIMARY KEY (file_id, label_id),
  FOREIGN KEY (company_id, label_id) REFERENCES file_labels (company_id, id) ON DELETE CASCADE
);
CREATE INDEX file_label_links_label_idx ON file_label_links (label_id);

-- Every company starts with its old folders as labels, plus Invoices, and each job file keeps its folder's label.
INSERT INTO file_labels (company_id, name, color, access, legacy_folder, sort_order)
SELECT c.id, l.name, l.color, l.access, l.folder, l.n
  FROM companies c
 CROSS JOIN (VALUES ('Plans', '#0b57d0', 'job', 'plans', 0), ('Permits', '#8a4b00', 'job', 'permits', 1), ('Site photos', '#0d652d', 'job', 'photos', 2),
                    ('Bids', '#5b2d90', 'money', 'bids', 3), ('Contracts', '#a50e3c', 'money', 'contracts', 4), ('Invoices', '#004a77', 'money', NULL, 5),
                    ('Other', '#444746', 'office', 'other', 6)) AS l(name, color, access, folder, n);
INSERT INTO file_label_links (company_id, file_id, label_id)
SELECT f.company_id, f.id, l.id FROM files f JOIN file_labels l ON l.company_id = f.company_id AND l.legacy_folder = f.folder
 WHERE f.project_id IS NOT NULL;

-- Access rules on files: as 0026, by access level for job files.
DROP POLICY files_select ON files;
DROP POLICY files_insert ON files;
DROP POLICY files_delete ON files;
CREATE POLICY files_select ON files FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.view')
    WHEN access = 'job' THEN app_can('projects.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = files.project_id)
    WHEN access = 'office' THEN app_can('projects.edit')
    ELSE app_can('financials.view') END);
CREATE POLICY files_insert ON files FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND uploaded_by = app_user_id() AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.edit')
    WHEN access = 'job' THEN app_can('projects.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = files.project_id)
    WHEN access = 'office' THEN app_can('projects.edit')
    ELSE app_can('financials.edit') END);
CREATE POLICY files_delete ON files FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND CASE
    WHEN client_id IS NOT NULL THEN app_can('financials.edit')
    WHEN access IN ('job', 'office') THEN app_can('projects.edit')
    ELSE app_can('financials.edit') END);
-- Relabelling a job file changes only its access level (and the old-folder record). It needs projects.edit, and
-- money rights when the file is, or becomes, money-only.
GRANT UPDATE (access, folder) ON files TO groundup_app;
CREATE POLICY files_update ON files FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND project_id IS NOT NULL AND app_can('projects.edit') AND (access <> 'money' OR app_can('financials.edit')))
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit') AND (access <> 'money' OR app_can('financials.edit')));

-- Labels: anyone in the company can read the list (to show tags on files they can see); Settings people manage it.
ALTER TABLE file_labels ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON file_labels TO groundup_app;
CREATE POLICY file_labels_select ON file_labels FOR SELECT TO groundup_app USING (company_id = app_company_id());
CREATE POLICY file_labels_write ON file_labels FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'))
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage'));

-- A file's labels: seen with the file (the files policy hides the rest), changed by whoever may relabel it.
ALTER TABLE file_label_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON file_label_links TO groundup_app;
CREATE POLICY file_label_links_select ON file_label_links FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND EXISTS (SELECT 1 FROM files f WHERE f.id = file_label_links.file_id));
CREATE POLICY file_label_links_insert ON file_label_links FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND EXISTS (SELECT 1 FROM files f WHERE f.id = file_label_links.file_id)
              AND (app_can('projects.edit') OR EXISTS (SELECT 1 FROM files f WHERE f.id = file_label_links.file_id AND f.uploaded_by = app_user_id())));
CREATE POLICY file_label_links_delete ON file_label_links FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM files f WHERE f.id = file_label_links.file_id));
