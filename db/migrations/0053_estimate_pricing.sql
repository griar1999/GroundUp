-- 0053_estimate_pricing.sql
-- Estimates priced from a price book: each line may carry a quantity, a unit and a unit cost (its amount is then
-- quantity x unit cost), where its price came from, and the drawing sheet it was taken off. The company keeps a
-- price book of items and assemblies and its markup rules (job site material & labor per square foot, overhead
-- and profit as a share of the rest, each with a minimum). An estimate can be saved as a numbered version, so a
-- BUDGET bid is kept when the FIRM bid is made from it.
-- Read and written by src/services/estimates.js (lines, versions) and src/services/price-book.js (items, rules)
-- through /api/projects/:id/estimate*, /api/price-items* and /api/estimate-rules (src/app.js); shown on a job's
-- Money > Estimate tab and in Settings > Price book (public/app.js).
--
-- All of it is money: financials.view to read, financials.edit to change, as estimates (0028). Money is whole cents.

CREATE TABLE price_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 60),
  -- ea, sf, lf, ls (lump sum), hr ... free text, short.
  unit text NOT NULL DEFAULT 'ea' CHECK (length(btrim(unit)) BETWEEN 1 AND 12),
  unit_cost_cents bigint NOT NULL DEFAULT 0 CHECK (unit_cost_cents BETWEEN 0 AND 100000000000),
  -- An assembly is a priced group of work (a new restroom), used like an item.
  assembly boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX price_items_name_idx ON price_items (company_id, lower(btrim(name)));

-- One row per company; a company with none uses the defaults in src/services/price-book.js.
CREATE TABLE estimate_rules (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  jsml_cents_per_sf integer NOT NULL CHECK (jsml_cents_per_sf BETWEEN 0 AND 10000000),
  jsml_min_cents bigint NOT NULL CHECK (jsml_min_cents BETWEEN 0 AND 100000000000),
  -- Overhead and profit in basis points (1500 = 15%).
  ohp_bp integer NOT NULL CHECK (ohp_bp BETWEEN 0 AND 10000),
  ohp_min_cents bigint NOT NULL CHECK (ohp_min_cents BETWEEN 0 AND 100000000000),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE estimate_lines
  -- NULL = a lump sum typed as an amount.
  ADD COLUMN qty numeric(12, 2) CHECK (qty IS NULL OR qty BETWEEN 0 AND 10000000),
  ADD COLUMN unit text CHECK (unit IS NULL OR length(unit) <= 12),
  ADD COLUMN unit_cost_cents bigint CHECK (unit_cost_cents IS NULL OR unit_cost_cents BETWEEN 0 AND 100000000000),
  -- Where the amount came from: typed, the price book, a subcontractor's bid, an allowance, a markup rule, or excluded.
  ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'book', 'sub', 'alw', 'rule', 'excl')),
  ADD COLUMN price_item_id uuid REFERENCES price_items(id) ON DELETE SET NULL,
  ADD COLUMN sheet text NOT NULL DEFAULT '' CHECK (length(sheet) <= 40),
  -- Which markup rule this line holds, if any; the rule sets its amount only while source = 'rule'.
  ADD COLUMN rule text CHECK (rule IN ('jsml', 'ohp'));
CREATE INDEX estimate_lines_price_item_idx ON estimate_lines (price_item_id) WHERE price_item_id IS NOT NULL;

-- The two markup lines of the UPS form already on estimates keep their typed amounts (source stays 'manual').
UPDATE estimate_lines SET rule = 'jsml' WHERE item = 'Job Site Material & Labor';
UPDATE estimate_lines SET rule = 'ohp' WHERE item = 'Contractor Overhead';

ALTER TABLE estimates ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 1000);

-- A saved version: the lines as they stood, kept whole so later edits never change it.
CREATE TABLE estimate_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  estimate_id uuid NOT NULL,
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('budget', 'firm')),
  total_cents bigint NOT NULL,
  lines jsonb NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (estimate_id, version),
  FOREIGN KEY (company_id, estimate_id) REFERENCES estimates (company_id, id) ON DELETE CASCADE
);

ALTER TABLE price_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE estimate_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE estimate_versions ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON price_items, estimate_rules TO groundup_app;
GRANT SELECT, INSERT ON estimate_versions TO groundup_app;

CREATE POLICY price_items_select ON price_items FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY price_items_write ON price_items FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY estimate_rules_select ON estimate_rules FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY estimate_rules_write ON estimate_rules FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
-- Versions follow their estimate (the sub-select runs under the estimates policies).
CREATE POLICY estimate_versions_select ON estimate_versions FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view') AND EXISTS (SELECT 1 FROM estimates e WHERE e.id = estimate_versions.estimate_id));
CREATE POLICY estimate_versions_insert ON estimate_versions FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM estimates e WHERE e.id = estimate_versions.estimate_id));

-- Every company starts with the prices of its past UPS Elite Bids (the same list as STARTER_PRICES in
-- src/services/price-book.js, which new companies get).
INSERT INTO price_items (company_id, name, category, unit, unit_cost_cents, assembly)
SELECT c.id, p.name, p.category, p.unit, p.cents, p.assembly
  FROM companies c
 CROSS JOIN (VALUES
   ('Dumpster', 'Demolition', 'ea', 330000, false),
   ('Demolition', 'Demolition', 'ls', 625000, false),
   ('Framing', 'Carpentry', 'ls', 275000, false),
   ('Patch & repair drywall', 'Carpentry', 'ls', 150000, false),
   ('Ceiling tiles', 'Ceiling', 'ls', 150000, false),
   ('2x4 LED, new', 'Lighting', 'ea', 12500, false),
   ('2x4 LED, relocate', 'Lighting', 'ea', 20000, false),
   ('EM unit', 'Lighting', 'ea', 25000, false),
   ('Outlets', 'Electrical', 'ls', 225000, false),
   ('Cord reel BH-J26', 'Electrical', 'ea', 80000, false),
   ('Cat6 cabling', 'Data', 'ls', 160000, false),
   ('Data boxes', 'Data', 'ls', 150000, false),
   ('Networking', 'Data', 'ls', 150000, false),
   ('Phone jacks', 'Phone', 'ls', 50000, false),
   ('Thermostat relocation', 'HVAC', 'ea', 15000, false),
   ('HVAC register', 'HVAC', 'ea', 70000, false),
   ('Fire head relocation', 'Fire & Safety', 'ls', 150000, false),
   ('Restroom, new', 'Restroom', 'ls', 1000000, true),
   ('Restroom, modify', 'Restroom', 'ls', 250000, false),
   ('Paint', 'Painting', 'sf', 400, false),
   ('LVT install', 'Flooring', 'sf', 350, false),
   ('Cove base', 'Flooring', 'sf', 50, false),
   ('Cabinetry install', 'Cabinetry', 'ls', 600000, false),
   ('Unload truck', 'Cabinetry', 'ls', 200000, false),
   ('Monitor header', 'Ceiling', 'ls', 100000, false),
   ('Graphics install', 'Graphics', 'ls', 300000, false),
   ('Window film', 'Graphics', 'ls', 200000, false),
   ('Trash / clean up', 'Clean up', 'ls', 150000, false),
   ('PM miscellaneous', 'Miscellaneous', 'ls', 100000, false)
 ) AS p(name, category, unit, cents, assembly);
