-- Reconcile (src/services/reconcile.js): bank and card statements checked,
-- line by line, against QuickBooks and the check register, so a company can
-- see where every dollar went.
--   * qb_payments       every payment out and deposit in the books (written
--                       only by the QuickBooks sync), to match lines against
--   * recon_accounts    the company's bank and card accounts
--   * recon_statements  one uploaded statement per account per month; closing
--                       it locks its lines
--   * recon_lines       the statement's lines and what each was matched to:
--                       a check, a QuickBooks payment, a job and a category
-- All of it is money: read with financials.view, changed with
-- financials.edit, never across companies. Amounts are whole cents and
-- signed: negative is money out of the account, positive is money in (for a
-- card, a charge is negative and a payment to the card positive).

CREATE TABLE qb_payments (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- "<kind>:<QuickBooks id>", e.g. "purchase:80".
  qb_id text NOT NULL CHECK (length(qb_id) <= 60),
  kind text NOT NULL CHECK (kind IN ('purchase', 'billpayment', 'payment', 'deposit')),
  txn_date date,
  payee text NOT NULL DEFAULT '' CHECK (length(payee) <= 200),
  amount_cents bigint NOT NULL,
  -- The check or reference number as typed in QuickBooks.
  doc_number text NOT NULL DEFAULT '' CHECK (length(doc_number) <= 60),
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 200),
  -- Set when the books tag the whole payment to one linked job.
  project_id uuid,
  PRIMARY KEY (company_id, qb_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX qb_payments_amount_idx ON qb_payments (company_id, amount_cents);

CREATE TABLE recon_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  kind text NOT NULL CHECK (kind IN ('bank', 'card')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX recon_accounts_name_key ON recon_accounts (company_id, lower(name));

CREATE TABLE recon_statements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  -- The first day of the statement's month.
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  opening_cents bigint,
  closing_cents bigint,
  file_name text NOT NULL DEFAULT '' CHECK (length(file_name) <= 200),
  -- Closed = every line matched or explained, and locked until reopened.
  closed_at timestamptz,
  closed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  UNIQUE (account_id, month),
  FOREIGN KEY (company_id, account_id) REFERENCES recon_accounts (company_id, id) ON DELETE CASCADE
);

CREATE TABLE recon_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  statement_id uuid NOT NULL,
  position integer NOT NULL,
  txn_date date NOT NULL,
  description text NOT NULL CHECK (length(description) <= 300),
  amount_cents bigint NOT NULL,
  check_number text NOT NULL DEFAULT '' CHECK (length(check_number) <= 20),
  -- What the line was found to be. A check line can be both in the register and in QuickBooks.
  check_id uuid REFERENCES checks(id) ON DELETE SET NULL,
  qb_payment_id text CHECK (length(qb_payment_id) <= 60),
  -- A person's own answer for a line the books do not have: which job, what for, a note.
  project_id uuid,
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 80),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  -- 'auto' = Metivo's match; 'person' = someone chose or cleared it, and auto-matching leaves it alone.
  matched_by text CHECK (matched_by IN ('auto', 'person')),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, statement_id) REFERENCES recon_statements (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id)
);
CREATE INDEX recon_lines_statement_idx ON recon_lines (statement_id, position);
-- One check and one QuickBooks payment clear at most one statement line.
CREATE UNIQUE INDEX recon_lines_check_key ON recon_lines (check_id) WHERE check_id IS NOT NULL;
CREATE UNIQUE INDEX recon_lines_qb_key ON recon_lines (company_id, qb_payment_id) WHERE qb_payment_id IS NOT NULL;

ALTER TABLE qb_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE recon_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE recon_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE recon_lines ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON qb_payments TO groundup_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON recon_accounts, recon_statements, recon_lines TO groundup_app;

CREATE POLICY qb_payments_select ON qb_payments FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY recon_accounts_select ON recon_accounts FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY recon_accounts_write ON recon_accounts FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY recon_statements_select ON recon_statements FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY recon_statements_write ON recon_statements FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY recon_lines_select ON recon_lines FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY recon_lines_write ON recon_lines FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
