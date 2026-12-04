-- QuickBooks, read-only (src/services/quickbooks.js). Metivo copies in what
-- the company chose on the QuickBooks connection screen and never writes to
-- the books:
--   * qb_customers  the customers/projects in the books, to pick a link from
--   * qb_links      which QuickBooks customer or project a Metivo job is
--   * qb_invoices   that customer's invoices, with what is still owed
--   * qb_costs      bill and expense lines tagged to that customer
-- Rows are written only by the sync, which runs as the system (no grants to
-- write here except the link, which owners and office staff choose). Reading
-- follows the money rules: financials.view, and only for jobs the person can
-- see. Amounts are whole cents.

ALTER TABLE connections ADD COLUMN synced_at timestamptz;
-- A short, plain reason the last sync failed (never a token or a response body).
ALTER TABLE connections ADD COLUMN sync_error text CHECK (length(sync_error) <= 300);
GRANT SELECT (synced_at, sync_error) ON connections TO groundup_app;

CREATE TABLE qb_customers (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  qb_id text NOT NULL CHECK (length(qb_id) <= 40),
  -- QuickBooks' full name, parents included: "UPS Store:UPS 5176".
  name text NOT NULL CHECK (length(name) <= 300),
  PRIMARY KEY (company_id, qb_id)
);

CREATE TABLE qb_links (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  qb_customer_id text NOT NULL CHECK (length(qb_customer_id) <= 40),
  -- True while the link is Metivo's own match by project number, not a person's choice.
  auto boolean NOT NULL DEFAULT false,
  PRIMARY KEY (company_id, project_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);

CREATE TABLE qb_invoices (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  qb_id text NOT NULL CHECK (length(qb_id) <= 40),
  doc_number text CHECK (length(doc_number) <= 60),
  memo text CHECK (length(memo) <= 300),
  txn_date date,
  due_date date,
  total_cents bigint NOT NULL,
  -- What is still owed; total - balance is what has been received.
  balance_cents bigint NOT NULL,
  PRIMARY KEY (company_id, qb_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX qb_invoices_project_idx ON qb_invoices (project_id);

CREATE TABLE qb_costs (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  -- "<kind>:<transaction id>:<line id>": one row per line, since one bill can cover several jobs.
  qb_id text NOT NULL CHECK (length(qb_id) <= 100),
  kind text NOT NULL CHECK (kind IN ('bill', 'check', 'card', 'cash')),
  vendor text CHECK (length(vendor) <= 200),
  -- The expense account or item the line was booked to.
  category text NOT NULL CHECK (length(category) <= 200),
  txn_date date,
  amount_cents bigint NOT NULL,
  PRIMARY KEY (company_id, qb_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX qb_costs_project_idx ON qb_costs (project_id);

ALTER TABLE qb_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE qb_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE qb_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE qb_costs ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON qb_customers, qb_invoices, qb_costs TO groundup_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON qb_links TO groundup_app;

-- Customer names are needed only to choose links, which is the settings people's job.
CREATE POLICY qb_customers_select ON qb_customers FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'));
CREATE POLICY qb_links_select ON qb_links FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND (app_can('settings.manage') OR app_can('financials.view')) AND EXISTS (SELECT 1 FROM projects p WHERE p.id = qb_links.project_id));
CREATE POLICY qb_links_write ON qb_links FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = qb_links.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = qb_links.project_id));
-- Money: only for people who may see money, and only on jobs they can see.
CREATE POLICY qb_invoices_select ON qb_invoices FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = qb_invoices.project_id));
CREATE POLICY qb_costs_select ON qb_costs FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = qb_costs.project_id));
