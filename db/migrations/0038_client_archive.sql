-- 0038_client_archive.sql
-- Archiving a client: it leaves the Clients list and the job form's client
-- picker but keeps its profile, jobs and history (a client with jobs cannot
-- be deleted). Set and cleared with PATCH /api/clients/:id { archived }
-- (src/services/clients.js). NULL means the client is active.
ALTER TABLE clients ADD COLUMN archived_at timestamptz;
