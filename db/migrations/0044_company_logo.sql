-- 0044_company_logo.sql
-- The company's own logo, shown on what it sends to clients (the invoice page
-- first). The picture itself is kept in file storage (R2) under the key
-- "<company id>/company/logo"; this table only says that there is one and what
-- kind of picture it is. Written by src/services/companies.js through
-- /api/company/logo in src/app.js.
--
-- Security: only PNG and JPEG are accepted (checked from the file's own first
-- bytes, never from its name), so nothing that can carry script (SVG, HTML)
-- is ever served back. Changing it is for an owner, like the company's name:
-- the existing companies_update policy (0001) already says so.

ALTER TABLE companies ADD COLUMN logo_mime text CHECK (logo_mime IN ('image/png', 'image/jpeg'));
-- Changes with every upload, so browsers fetch the new picture instead of an old copy.
ALTER TABLE companies ADD COLUMN logo_version integer NOT NULL DEFAULT 0;
GRANT UPDATE (logo_mime, logo_version) ON companies TO groundup_app;
