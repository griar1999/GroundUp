-- 0042_ledger_tabs.sql
-- Two more tabs of the company's own spreadsheet, kept as read-only copies:
--   * card_charges  the card ledger ("AMEX Ledger"): one row per card charge
--   * labor_lines   the labor ledger: one row per person per pay line
-- Together with checks (0017), typed job costs (0010) and the QuickBooks
-- copies (0029) they feed the "Money out" screen (src/services/ledger.js),
-- which counts every dollar once.
--
-- The spreadsheet is the truth: each read replaces the company's rows with
-- what the tab holds now (src/services/sheets.js, running as the system), so
-- a correction made in the sheet shows here after the next read. The app role
-- may only read.
--
-- Security: these rows are money and pay, so reading needs financials.view,
-- the same as checks. Crew and outside collaborators never receive them.
-- The foreign key carries company_id because foreign-key checks ignore
-- row-level security.
--
-- Units: amounts are whole US cents (bigint). A card credit (a refund) is a
-- negative amount. Dates are calendar days with no time zone.

CREATE TABLE card_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- NULL = no job: overhead, or a job number Metivo does not know yet.
  project_id uuid,
  charge_date date NOT NULL,
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 200),
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 80),
  -- The sheet's own "Project #" cell as written: "UPS8166", or a bucket such as "Subscription".
  project_text text NOT NULL DEFAULT '' CHECK (length(project_text) <= 60),
  -- The sheet's "Matched" column: N means there is no receipt for the charge.
  has_receipt boolean NOT NULL DEFAULT false,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN -100000000000 AND 100000000000),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id)
);
CREATE INDEX card_charges_company_date_idx ON card_charges (company_id, charge_date DESC);

CREATE TABLE labor_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid,
  work_date date NOT NULL,
  pay_date date,
  person text NOT NULL CHECK (length(btrim(person)) BETWEEN 1 AND 120),
  -- Pay per day (or a flat amount when no days are written).
  rate_cents bigint CHECK (rate_cents BETWEEN 0 AND 100000000000),
  days numeric(8, 2),
  hours numeric(8, 2),
  paid_cents bigint NOT NULL CHECK (paid_cents BETWEEN 0 AND 100000000000),
  -- The sheet's own "Location" cell as written: "UPS8166".
  location text NOT NULL DEFAULT '' CHECK (length(location) <= 60),
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id)
);
CREATE INDEX labor_lines_company_date_idx ON labor_lines (company_id, work_date DESC);

ALTER TABLE card_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE labor_lines ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON card_charges, labor_lines TO groundup_app;
CREATE POLICY card_charges_select ON card_charges FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY labor_lines_select ON labor_lines FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
