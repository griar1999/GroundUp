-- 0081_dropbox_folder_id.sql
-- A linked job folder is followed when it moves (owner, 2026-12-22: job folders live in
-- Ventures/Tectura/<client>/Approved and move to .../Completed when the job is done). src/services/dropbox.js:
--   * projects.dropbox_folder_id: Dropbox's own id for the job's folder ("id:..."), which stays the same when the folder
--     is moved or renamed. Before each read or copy the folder's current path is looked up by this id and
--     projects.dropbox_folder is brought up to date. Empty for folders linked before this (they are found by path).
-- Written as the system by the Dropbox routes in src/app.js after the person's own access is checked, and by the daily
-- run (src/worker.js). No new policy: projects' existing row-level security covers the column.

ALTER TABLE projects ADD COLUMN dropbox_folder_id text CHECK (length(dropbox_folder_id) <= 200);
