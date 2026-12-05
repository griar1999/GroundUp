-- 0032_monday.sql
-- Monday.com joins the services a company can connect (src/services/monday.js
-- brings a board's items in as jobs). Only the list of allowed names changes;
-- the table, its row-level security and its grants stay as 0027 made them.
ALTER TABLE connections DROP CONSTRAINT connections_provider_check;
ALTER TABLE connections ADD CONSTRAINT connections_provider_check CHECK (provider IN ('dropbox', 'box', 'gdrive', 'monday', 'gmail', 'quickbooks', 'plaid'));
