-- 0065_invoice_due_date.sql
-- An invoice's due date (owner, 2026-12-13: "when sending the invoice allow to edit the due date"). Chosen in the send
-- panel each time an invoice goes out (prefilled from the client's payment terms, "Net 30" = 30 days; none = the day it
-- is sent, "Due on receipt"). Shown on the client's invoice page with the terms worked out from it, and in the e-mail.
-- Written by src/services/invoices.js send(); read by publicView() and the job's Money tab. Empty for invoices sent
-- before this column existed: their page keeps saying "Due on receipt", as it did when they were sent.

ALTER TABLE invoices ADD COLUMN due_on date;
