-- 0017_checks.sql
-- The check register: every check the company writes, each tied to a job
-- where it belongs to one. Replaces the spreadsheet register. Shown on the
-- Checks screen and in each job's Costs and Profit cards (public/app.js);
-- read and written by src/services/checks.js through /api/checks in
-- src/app.js.
--
-- The columns mirror the register companies already keep in a spreadsheet
-- (Date, Check #, Amount, Category, Payable, Description, Invoice, Job), so
-- a later Google Sheet sync can fill the same table.
--
-- Security: checks are money, so they follow 0010 exactly: financials.view to
-- read, financials.edit to change, in their own table so crew (who can read
-- jobs) never see them. The foreign key carries company_id because
-- foreign-key checks ignore row-level security.
--
-- Units: amounts are whole US cents (bigint). check_date is a calendar day
-- with no time zone.

CREATE TABLE checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- NULL = not assigned to a job yet (overhead, or waiting to be tagged).
  project_id uuid,
  check_date date NOT NULL,
  -- Text, not a number: registers hold "2318", "ACH", "EFT-12".
  check_number text NOT NULL DEFAULT '' CHECK (length(check_number) <= 20),
  payee text NOT NULL CHECK (length(btrim(payee)) BETWEEN 1 AND 120),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 100000000000),
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 80),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 200),
  invoice text NOT NULL DEFAULT '' CHECK (length(invoice) <= 60),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  -- Jobs are archived, never deleted, so a check never loses its job.
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id)
);
CREATE INDEX checks_company_date_idx ON checks (company_id, check_date DESC);
CREATE INDEX checks_project_idx ON checks (project_id);

ALTER TABLE checks ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON checks TO groundup_app;
CREATE POLICY checks_select ON checks FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY checks_insert ON checks FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY checks_update ON checks FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY checks_delete ON checks FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'));

-- A receipt or invoice can be clipped to a check, like to a payment or cost
-- (0013). A check may have no job, so project_id becomes optional for files.
-- The policies in 0013 already treat every file that is not on a schedule
-- step as money, which is right for checks, so they are left as they are.
ALTER TABLE attachments ALTER COLUMN project_id DROP NOT NULL;
ALTER TABLE attachments ADD COLUMN check_id uuid;
ALTER TABLE attachments ADD FOREIGN KEY (company_id, check_id) REFERENCES checks (company_id, id) ON DELETE CASCADE;
ALTER TABLE attachments DROP CONSTRAINT attachments_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_one_owner CHECK (num_nonnulls(task_id, payment_id, cost_id, check_id) = 1);
CREATE INDEX attachments_check_idx ON attachments (check_id);
