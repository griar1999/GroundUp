-- 0016_document_recipient_email.sql
-- The client's email on a contract or change order, so GroundUp can email
-- the signing link itself (src/services/email.js) instead of the sender
-- copying it by hand. Read and written by src/services/documents.js.
-- Optional: with no address the link is still shown to share as before.
-- Same audience as the rest of the document (financials.view), by the
-- existing row-level security on documents (0011).

ALTER TABLE documents ADD COLUMN recipient_email text NOT NULL DEFAULT '' CHECK (length(recipient_email) <= 254);
