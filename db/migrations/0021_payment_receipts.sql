-- 0021_payment_receipts.sql
-- Money actually received from the client, recorded against a job's payment
-- lines: amount, day, how it was paid and the check number. Read and written
-- by src/services/project-money.js through /api/projects/:id/receipts and
-- /api/receipts/:id in src/app.js; entered with "Record payment" on the
-- job's Payments card (public/app.js).
--
-- Why a table of its own: one check can cover part of a line, or several
-- lines, and the company needs to see which check paid what. Each row is the
-- part of one payment that went to one line.
--
-- project_payments.paid_cents is the running total received on a line, kept
-- in step by the service so lists and the board do not have to add receipts
-- up. A line is "received" (received_on set) once paid_cents reaches its
-- amount. Lines marked received before this migration count as paid in full.
--
-- Money rules as everywhere else: financials.view to see, financials.edit to
-- change, crew see nothing. Amounts are whole US cents.

ALTER TABLE project_payments ADD COLUMN paid_cents bigint NOT NULL DEFAULT 0 CHECK (paid_cents >= 0);
UPDATE project_payments SET paid_cents = amount_cents WHERE received_on IS NOT NULL;

CREATE TABLE payment_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000000),
  received_on date NOT NULL,
  method text NOT NULL CHECK (method IN ('check', 'ach', 'card', 'cash', 'other')),
  -- Check number or other reference, as the company writes it.
  reference text NOT NULL DEFAULT '' CHECK (length(reference) <= 40),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, payment_id) REFERENCES project_payments (company_id, id) ON DELETE CASCADE
);
CREATE INDEX payment_receipts_project_idx ON payment_receipts (project_id, received_on);

ALTER TABLE payment_receipts ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON payment_receipts TO groundup_app;

CREATE POLICY payment_receipts_select ON payment_receipts FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY payment_receipts_insert ON payment_receipts FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY payment_receipts_delete ON payment_receipts FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'));
