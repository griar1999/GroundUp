-- 0014_spreadsheet_attachments.sql
-- Lets Excel workbooks (.xlsx, .xls) and CSV files be clipped to a step,
-- payment or cost, beside the PDFs and photos allowed by 0013. Read and
-- written by src/services/attachments.js.
--
-- Security: the type is still decided by the server from the file's contents
-- and name, never taken from the browser. Spreadsheets and CSV are always
-- sent back as a download, never shown inside the GroundUp page, so nothing
-- in them can run as part of the site.

ALTER TABLE attachments DROP CONSTRAINT attachments_mime_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_mime_check CHECK (mime IN (
  'application/pdf', 'image/jpeg', 'image/png',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/csv'
));
