-- 0028_estimates.sql
-- Estimates: the bid for a job, line by line, in the layout of the client's
-- own bid form (for example The UPS Store "Laser Lite Bid Estimate Form":
-- section > category > item, each with a bid amount and a comment).
-- One estimate per job. Read and written by src/services/estimates.js.
--
-- An estimate is money, so it follows the money rules: only people with
-- financials.view see it, only financials.edit change it, and never across
-- companies or for a job the person cannot see.

CREATE TABLE estimates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid NOT NULL UNIQUE,
  -- Which built-in form the lines were copied from (src/services/estimates.js TEMPLATES).
  template text NOT NULL CHECK (length(template) BETWEEN 1 AND 40),
  -- Budget = a number to plan with before final drawings; firm = a price the company stands behind.
  kind text NOT NULL DEFAULT 'budget' CHECK (kind IN ('budget', 'firm')),
  size_sf integer CHECK (size_sf BETWEEN 1 AND 10000000),
  due_date date,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);

CREATE TABLE estimate_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  estimate_id uuid NOT NULL,
  position integer NOT NULL,
  section text NOT NULL CHECK (length(section) <= 120),
  category text NOT NULL CHECK (length(btrim(category)) BETWEEN 1 AND 120),
  item text NOT NULL CHECK (length(btrim(item)) BETWEEN 1 AND 200),
  -- Whole cents, never fractions of a cent.
  bid_cents bigint NOT NULL DEFAULT 0 CHECK (bid_cents BETWEEN 0 AND 100000000000),
  comment text NOT NULL DEFAULT '' CHECK (length(comment) <= 300),
  -- true = a line the company added itself; only those can be removed, so the client's form stays whole.
  custom boolean NOT NULL DEFAULT false,
  FOREIGN KEY (company_id, estimate_id) REFERENCES estimates (company_id, id) ON DELETE CASCADE
);
CREATE INDEX estimate_lines_estimate_idx ON estimate_lines (estimate_id, position);

ALTER TABLE estimates ENABLE ROW LEVEL SECURITY;
ALTER TABLE estimate_lines ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON estimates, estimate_lines TO groundup_app;

-- The job must be one the person can see: the sub-select runs under the projects policies.
CREATE POLICY estimates_select ON estimates FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = estimates.project_id));
CREATE POLICY estimates_write ON estimates FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = estimates.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = estimates.project_id));

-- Lines follow their estimate: the sub-select runs under the estimates policies above.
CREATE POLICY estimate_lines_select ON estimate_lines FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM estimates e WHERE e.id = estimate_lines.estimate_id));
CREATE POLICY estimate_lines_write ON estimate_lines FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM estimates e WHERE e.id = estimate_lines.estimate_id))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM estimates e WHERE e.id = estimate_lines.estimate_id));

-- A "Bidding" status for jobs that are still bids, listed first because it
-- comes first in a job's life. Companies that already have one keep theirs.
UPDATE status_options SET sort_order = sort_order + 1
 WHERE kind = 'group' AND company_id NOT IN (SELECT company_id FROM status_options WHERE kind = 'group' AND lower(label) = 'bidding');
INSERT INTO status_options (company_id, kind, label, color, sort_order)
SELECT c.id, 'group', 'Bidding', '#579bfc', 0 FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM status_options s WHERE s.company_id = c.id AND s.kind = 'group' AND lower(s.label) = 'bidding');
