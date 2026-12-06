-- 0046_change_order_lines_on_documents.sql
-- A change-order document can now be written from the change orders already
-- listed on the job (Money tab > Change orders): its title, its "proposed
-- changes" and its amount are picked up from those lines. document_id says
-- which document covers a line.
--
-- Why it matters for money: a change-order line raised the contract by its
-- amount the moment it was added (src/services/project-money.js). A document
-- that covers such lines must not raise the contract a second time when the
-- client signs it, so signing checks for covered lines first
-- (src/services/documents.js). A document typed by hand, covering no line,
-- still adds its amount on signing, as before.
--
-- A cancelled (void) document no longer covers its lines; they can go on the
-- next one. The foreign key carries company_id because foreign-key checks
-- ignore row-level security.

ALTER TABLE documents ADD CONSTRAINT documents_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE project_payments ADD COLUMN document_id uuid;
ALTER TABLE project_payments ADD FOREIGN KEY (company_id, document_id) REFERENCES documents (company_id, id) ON DELETE SET NULL (document_id);
CREATE INDEX project_payments_document_idx ON project_payments (document_id) WHERE document_id IS NOT NULL;
