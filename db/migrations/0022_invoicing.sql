-- 0022_invoicing.sql
-- Invoices raised from payment milestones (the Invoicing module).
-- Read and written by src/services/invoices.js through the invoicing routes
-- in src/app.js and the daily reminder run in src/worker.js; shown on the
-- Settings "Invoicing" card, a job's Payments card and the client's
-- /invoice page (public/app.js).
--
-- How it fits together:
--   * A payment milestone can be tied to one schedule step
--     (payment_milestones.step_id). When a job's payments are filled in from
--     the milestones, each line remembers that step's name
--     (project_payments.invoice_step), because a job's schedule holds its
--     own copy of each step and matches by name.
--   * Checking that step off on the job raises an invoice for the line.
--     companies.invoice_mode decides what happens next: 'auto' sends it to
--     the client at once, 'approval' leaves it waiting for a person with
--     financials.edit to send it.
--   * A few days before the step's scheduled date (companies.reminder_days,
--     0 = never) the owner and the client get a heads-up email.
--     project_payments.reminded_for holds the date already reminded about,
--     so a rescheduled step is reminded about again but never twice.
--
-- Security:
--   * Invoices are money: only financials.view can read them, crew never.
--   * The app role cannot write invoices at all. The person who checks off a
--     step is often a project manager with no access to money, so invoices
--     are raised by the server (withSystem) after it has checked the request,
--     always for the company in the server's own context. That is also what
--     keeps invoice numbers gapless and in order per company.
--   * The client opens an invoice with a private link. Only a hash of the
--     link's secret is stored, as with signing links (0015).
--   * Sending mode, reminder days and the next invoice number are the
--     owner's to set (the companies update policy is owner-only). A company
--     picks its own numbering, for example to carry on from its old system;
--     the service refuses a number at or below one already used.

ALTER TABLE companies
  ADD COLUMN invoice_mode text NOT NULL DEFAULT 'approval' CHECK (invoice_mode IN ('auto', 'approval')),
  ADD COLUMN reminder_days integer NOT NULL DEFAULT 3 CHECK (reminder_days BETWEEN 0 AND 14),
  ADD COLUMN next_invoice_number integer NOT NULL DEFAULT 1001;
GRANT UPDATE (invoice_mode, reminder_days, next_invoice_number) ON companies TO groundup_app;

-- The companies that exist today asked for invoices to go out on their own.
UPDATE companies SET invoice_mode = 'auto';

ALTER TABLE payment_milestones
  ADD COLUMN step_id uuid,
  ADD FOREIGN KEY (company_id, step_id) REFERENCES status_options (company_id, id) ON DELETE SET NULL (step_id);

ALTER TABLE project_payments
  ADD COLUMN invoice_step text NOT NULL DEFAULT '' CHECK (length(invoice_step) <= 200),
  ADD COLUMN reminded_for date;

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  -- One invoice per payment line; removing the line removes its invoice.
  payment_id uuid NOT NULL UNIQUE,
  number integer NOT NULL,
  -- pending: raised, waiting for a person to send it. sent: issued to the client.
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent')),
  issued_on date NOT NULL,
  sent_at timestamptz,
  -- The address it was last emailed to; empty when it was shared by hand.
  sent_to text NOT NULL DEFAULT '' CHECK (length(sent_to) <= 320),
  token_hash text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, payment_id) REFERENCES project_payments (company_id, id) ON DELETE CASCADE
);
CREATE INDEX invoices_project_idx ON invoices (project_id);

ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON invoices TO groundup_app;
CREATE POLICY invoices_select ON invoices FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));

-- Two more email occasions a company can reword (Settings > Templates).
ALTER TABLE templates DROP CONSTRAINT templates_slot_check;
ALTER TABLE templates ADD CONSTRAINT templates_slot_check CHECK (slot IN ('signature_request', 'invoice', 'milestone_reminder'));

-- Starters for the companies that already exist. Keep the wording in step
-- with STARTER_TEMPLATES in src/services/defaults.js.
INSERT INTO templates (company_id, kind, name, slot, subject, body, is_starter)
SELECT c.id, 'message', t.name, t.slot, t.subject, t.body, true
  FROM companies c
 CROSS JOIN (VALUES
   (1, 'Invoice', 'invoice', 'Invoice {{Invoice number}} for {{Job name}}: {{Amount}}',
    E'Hello {{Client}},\n\n{{Company}} sent you invoice {{Invoice number}} for {{Job name}}: {{Payment}}, {{Amount}}.'),
   (2, 'Milestone reminder', 'milestone_reminder', '{{Step}} for {{Job name}} is scheduled for {{Date}}',
    E'Hello,\n\n{{Step}} for {{Job name}} is scheduled for {{Date}}. The {{Payment}} payment of {{Amount}} will be invoiced when it is complete.\n\nThis is only a reminder. Nothing is due yet.')
 ) AS t (ord, name, slot, subject, body)
 ORDER BY c.id, t.ord;
