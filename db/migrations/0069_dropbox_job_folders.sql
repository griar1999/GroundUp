-- 0069_dropbox_job_folders.sql
-- A job tied to its own folder in the company's Dropbox (owner, 2026-12-14: "Bring files in, Link a job folder, Use my
-- folder names"). src/services/dropbox.js:
--   * projects.dropbox_folder: the job's folder as Dropbox shows it ("/Jobs/UPS 8157"). Tectura's job files are copied
--     into it, under a sub-folder per file label, instead of /Metivo/<job name>/; files added to it in Dropbox are
--     brought into the job. Empty = not tied (files go to /Metivo/<job name>/ as before, when copying is on).
--   * projects.dropbox_cursor: where the last read of that folder stopped (Dropbox list_folder cursor), so the next read
--     only sees what changed. Cleared when the folder changes.
--   * files.dropbox_id: the Dropbox file a job file came from or was copied to ("id:..."), so the same file is never
--     brought in twice or sent back to Dropbox.
-- Written as the system by the Dropbox routes in src/app.js after the person's own access to the job is checked, and by
-- the daily run (src/worker.js).

ALTER TABLE projects ADD COLUMN dropbox_folder text CHECK (length(dropbox_folder) <= 1000);
ALTER TABLE projects ADD COLUMN dropbox_cursor text CHECK (length(dropbox_cursor) <= 4000);
ALTER TABLE files ADD COLUMN dropbox_id text CHECK (length(dropbox_id) <= 200);
CREATE INDEX files_dropbox_id_idx ON files (company_id, dropbox_id) WHERE dropbox_id IS NOT NULL;
