-- 0045_job_invoice.sql
-- An invoice for the whole job: the contract, every change order, what has
-- been paid and what is due, sent from the Amount card of a job's Money tab.
-- Until now every invoice belonged to one payment line; a whole-job invoice
-- belongs to the job and to no single line, so payment_id may be empty.
-- A job has at most one such invoice: sending it again re-sends the same
-- number with a fresh link, like a line's invoice.
-- Raised and read by src/services/invoices.js.
--
-- Also the company's own words printed at the foot of its invoices (how to
-- pay: wire and ACH details, where to send a check). Typed by an owner on
-- Settings > Money > Invoicing. It is shown to every client who is sent an
-- invoice, so it is for payment instructions the company gives out anyway.

ALTER TABLE invoices ALTER COLUMN payment_id DROP NOT NULL;
CREATE UNIQUE INDEX invoices_one_per_job ON invoices (project_id) WHERE payment_id IS NULL;

ALTER TABLE companies ADD COLUMN invoice_note text NOT NULL DEFAULT '' CHECK (length(invoice_note) <= 1000);
GRANT UPDATE (invoice_note) ON companies TO groundup_app;
