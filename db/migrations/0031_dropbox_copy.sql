-- 0031_dropbox_copy.sql
-- Copies of job files in the company's own Dropbox (src/services/dropbox.js).
-- A job file is copied once; where it landed is kept so it is never sent twice.
-- NULL means "not copied yet" (Dropbox not connected, the switch is off, or
-- the copy is still waiting for the next run).
ALTER TABLE files ADD COLUMN dropbox_path text CHECK (length(dropbox_path) <= 1000);
-- The daily run looks for what is still waiting, per company.
CREATE INDEX files_dropbox_waiting_idx ON files (company_id) WHERE dropbox_path IS NULL AND project_id IS NOT NULL;
