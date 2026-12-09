-- 0055_subcontractor_bids.sql
-- Subcontractor bidding: the company's list of subcontractors; on a job, one bid package per trade (a scope list,
-- the drawings, a due date); invites sent to subs on a private link where they price each scope item (or the
-- company types in a quote they sent); the bids compared side by side; and the award, which records a subcontract
-- (sent as a PDF and on a signing link) and the subcontract's later change orders, from which each sub's
-- change-order history is worked out.
-- Read and written by src/services/subs.js (the list, history) and src/services/bids.js (packages, invites,
-- comparison, award, subcontracts) through /api/subs*, /api/projects/:id/bid-packages, /api/bid-packages/*,
-- /api/bid-invites/*, /api/subcontracts/* and /api/public/bid/:token* (src/app.js); shown on Team > Subcontractors,
-- a job's Bids tab and the sub's bid page (public/app.js).
--
-- Security: bids and subcontracts carry prices, so they follow the money rules: financials.view to see,
-- financials.edit to change, crew see none of it. A sub has no Tectura login: their page is limited by the service
-- to the one invite their link names, and only a scrambled copy of the link's secret is stored (as 0011).
-- Money is whole cents.

CREATE TABLE subs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  trades text[] NOT NULL DEFAULT '{}' CHECK (cardinality(trades) <= 10),
  contact_name text NOT NULL DEFAULT '' CHECK (length(contact_name) <= 120),
  email text NOT NULL DEFAULT '' CHECK (length(email) <= 254),
  phone text NOT NULL DEFAULT '' CHECK (length(phone) <= 40),
  license text NOT NULL DEFAULT '' CHECK (length(license) <= 60),
  -- When the certificate of insurance runs out; a sub whose certificate has run out is not recommended.
  coi_expires date,
  preferred boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX subs_name_idx ON subs (company_id, lower(btrim(name)));

CREATE TABLE bid_packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  trade text NOT NULL CHECK (length(btrim(trade)) BETWEEN 1 AND 60),
  -- The scope list every sub prices: [{ "key": "k1", "name": "Service & panel" }, ...], 1 to 60 items.
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'array'),
  due_at timestamptz,
  walkthrough_at timestamptz,
  -- How many weeks the work may take; a bid that needs longer is flagged.
  schedule_weeks integer CHECK (schedule_weeks BETWEEN 1 AND 520),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  -- The job's files the subs may download from their page.
  file_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(file_ids) <= 40),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'awarded')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX bid_packages_project_idx ON bid_packages (project_id);

CREATE TABLE bid_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  package_id uuid NOT NULL,
  sub_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  viewed_at timestamptz,
  reminded_at timestamptz,
  submitted_at timestamptz,
  -- The sub's price per scope item: { "<key>": cents } ; a key set to null is excluded by the sub; a key missing is not priced.
  prices jsonb CHECK (prices IS NULL OR jsonb_typeof(prices) = 'object'),
  total_cents bigint CHECK (total_cents IS NULL OR total_cents BETWEEN 0 AND 100000000000),
  exclusions text NOT NULL DEFAULT '' CHECK (length(exclusions) <= 2000),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  schedule_weeks integer CHECK (schedule_weeks BETWEEN 1 AND 520),
  -- Where the bid came from: the sub's page, a PDF quote read by the reader, or typed by the company.
  source text CHECK (source IN ('page', 'pdf', 'typed')),
  quote_file_name text NOT NULL DEFAULT '' CHECK (length(quote_file_name) <= 200),
  quote_base64 text,
  declined boolean NOT NULL DEFAULT false,
  UNIQUE (package_id, sub_id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, package_id) REFERENCES bid_packages (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, sub_id) REFERENCES subs (company_id, id)
);
CREATE INDEX bid_invites_sub_idx ON bid_invites (sub_id);

CREATE TABLE subcontracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  package_id uuid NOT NULL,
  sub_id uuid NOT NULL,
  -- The scope items this subcontract covers (keys of the package's scope), and their total.
  item_keys text[] NOT NULL CHECK (cardinality(item_keys) BETWEEN 1 AND 60),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 100000000000),
  -- The signing copy (documents.kind = 'subcontract'), once sent.
  document_id uuid,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, package_id) REFERENCES bid_packages (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, sub_id) REFERENCES subs (company_id, id)
);
CREATE INDEX subcontracts_sub_idx ON subcontracts (sub_id);

-- Change orders on a subcontract (what the sub's price moved by after award); a sub's change-order rate is the sum
-- of these over the sum of its subcontracts.
CREATE TABLE subcontract_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  subcontract_id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN -100000000000 AND 100000000000),
  change_date date,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, subcontract_id) REFERENCES subcontracts (company_id, id) ON DELETE CASCADE
);

ALTER TABLE documents DROP CONSTRAINT documents_kind_check;
ALTER TABLE documents ADD CONSTRAINT documents_kind_check CHECK (kind IN ('contract', 'change_order', 'other', 'proposal', 'subcontract'));

ALTER TABLE subs ENABLE ROW LEVEL SECURITY;
ALTER TABLE bid_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE bid_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE subcontracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE subcontract_changes ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON subs, bid_packages, bid_invites, subcontracts, subcontract_changes TO groundup_app;

CREATE POLICY subs_select ON subs FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY subs_write ON subs FOR ALL TO groundup_app USING (company_id = app_company_id() AND app_can('financials.edit')) WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
-- Packages, subcontracts: the job must be one this person can see.
CREATE POLICY bid_packages_select ON bid_packages FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = bid_packages.project_id));
CREATE POLICY bid_packages_write ON bid_packages FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = bid_packages.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = bid_packages.project_id));
CREATE POLICY bid_invites_select ON bid_invites FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM bid_packages b WHERE b.id = bid_invites.package_id));
CREATE POLICY bid_invites_write ON bid_invites FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM bid_packages b WHERE b.id = bid_invites.package_id))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM bid_packages b WHERE b.id = bid_invites.package_id));
-- A sub's history counts every job's subcontracts of the company (money people only), so these follow the company,
-- not the job list.
CREATE POLICY subcontracts_select ON subcontracts FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY subcontracts_write ON subcontracts FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = subcontracts.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = subcontracts.project_id));
CREATE POLICY subcontract_changes_select ON subcontract_changes FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY subcontract_changes_write ON subcontract_changes FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
