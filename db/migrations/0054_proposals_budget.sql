-- 0054_proposals_budget.sql
-- A proposal made from a job's estimate and sent to the client on the same private signing link as contracts
-- (0011): the client reads the scope, allowances, exclusions and total, then approves it by signing, or asks for
-- changes. Approval marks the job awarded and keeps the estimate as it stood as the job's budget; spending on the
-- job (the Money out rows, src/services/ledger.js) is then put against the budget's lines.
-- Read and written by src/services/documents.js (proposals, viewing, approving, change requests),
-- src/services/estimates.js (the proposal's wording, approval) and src/services/budget.js (budget vs actual)
-- through /api/projects/:id/estimate/proposal, /api/projects/:id/budget* and /api/public/sign/:token* (src/app.js);
-- shown on a job's Money tab and on the signing page (public/app.js).
--
-- Money: financials.view to read, financials.edit to change, as estimates and documents. The client's side runs
-- outside row-level security and is limited by the service to the one document their link names.

ALTER TABLE documents DROP CONSTRAINT documents_kind_check;
ALTER TABLE documents ADD CONSTRAINT documents_kind_check CHECK (kind IN ('contract', 'change_order', 'other', 'proposal'));
-- When the client first opened the link (shown to the company as "Viewed").
ALTER TABLE documents ADD COLUMN viewed_at timestamptz;
-- The client's words when they ask for changes to a proposal instead of approving it; the proposal stays open.
ALTER TABLE documents ADD COLUMN change_request text CHECK (change_request IS NULL OR length(change_request) <= 2000);
ALTER TABLE documents ADD COLUMN change_requested_at timestamptz;

-- The approved estimate: when, and which saved version is the job's budget (estimate_versions, 0053).
ALTER TABLE estimates ADD COLUMN approved_at timestamptz;
ALTER TABLE estimates ADD COLUMN approved_version integer;

-- The exclusions every proposal lists, as the company writes them (one per line). NULL = the default list in
-- src/services/price-book.js.
ALTER TABLE estimate_rules ADD COLUMN exclusions text CHECK (exclusions IS NULL OR length(exclusions) <= 2000);

-- Which budget line (an estimate category) a payment on the job is counted against. row_key names a Money out
-- row as "<source>:<id>" (labor, card, check, cost, books), the same key src/services/ledger.js gives it.
CREATE TABLE budget_links (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  row_key text NOT NULL CHECK (length(row_key) BETWEEN 3 AND 80),
  category text NOT NULL CHECK (length(btrim(category)) BETWEEN 1 AND 120),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, project_id, row_key),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);

ALTER TABLE budget_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON budget_links TO groundup_app;
CREATE POLICY budget_links_select ON budget_links FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = budget_links.project_id));
CREATE POLICY budget_links_write ON budget_links FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = budget_links.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = budget_links.project_id));
