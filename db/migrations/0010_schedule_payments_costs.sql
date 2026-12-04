-- 0010_schedule_payments_costs.sql
-- Three things the job page needs so one card can say "what is next and what
-- is late" instead of a row of separate date and status columns:
--
--   1. Starter schedule steps: a per-company list (status_options with
--      kind = 'step') that is copied onto every new job's schedule
--      (project_tasks) by src/services/projects.js. Edited in Settings.
--   2. payment_milestones: each company's own way of splitting a contract
--      into bills, and project_payments: the bills on one job, each with the
--      day it was billed and the day it was received.
--   3. project_costs: what was spent on a job and who paid for it.
--
-- Milestones, payments and costs are read and written by
-- src/services/project-money.js through /api/settings/milestones,
-- /api/projects/:id/payments, /api/payments/:id,
-- /api/projects/:id/costs and /api/costs/:id in src/app.js.
--
-- Security: payments and costs are money, so they follow 0008 exactly. They
-- live in their own tables (crew can read projects, and row-level security
-- works on whole rows), seeing them needs financials.view and changing them
-- needs financials.edit. Foreign keys carry company_id because foreign-key
-- checks ignore row-level security.
--
-- Units: every amount is whole US cents (bigint). Dates are calendar days
-- with no time zone, like the job dates in 0007.

ALTER TABLE status_options DROP CONSTRAINT status_options_kind_check;
ALTER TABLE status_options ADD CONSTRAINT status_options_kind_check
  CHECK (kind IN ('phase', 'payment', 'signature', 'delivery', 'group', 'type', 'step'));

-- How this company bills a contract: its own list of payment milestones,
-- each a name and a share of the contract in percent ("Deposit", 15). Nothing
-- about the split is built into the app; a new company starts with an empty
-- list and writes its own in Settings. The list is only used to fill in a
-- job's payments from its contract amount; each job's payments can then be
-- changed freely, so editing this list never rewrites existing jobs.
-- Percentages are not amounts, so office staff who manage Settings may edit
-- them; people who can see money may read them.
CREATE TABLE payment_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 60),
  -- Share of the contract, up to two decimals (33.33).
  percent numeric(5,2) NOT NULL CHECK (percent > 0 AND percent <= 100),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_milestones_company_idx ON payment_milestones (company_id, sort_order);
ALTER TABLE payment_milestones ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_milestones TO groundup_app;
CREATE POLICY payment_milestones_select ON payment_milestones FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND (app_can('settings.manage') OR app_can('financials.view')));
CREATE POLICY payment_milestones_insert ON payment_milestones FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage'));
CREATE POLICY payment_milestones_update ON payment_milestones FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY payment_milestones_delete ON payment_milestones FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'));

CREATE TABLE project_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 100000000000),
  -- NULL = not billed yet / not received yet.
  billed_on date,
  received_on date,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX project_payments_project_idx ON project_payments (project_id, sort_order);

CREATE TABLE project_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 200),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 100000000000),
  -- Who paid, as the company writes it ("Elite", "Client"). Free text.
  paid_by text NOT NULL DEFAULT '' CHECK (length(paid_by) <= 80),
  cost_date date,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX project_costs_project_idx ON project_costs (project_id, cost_date);

ALTER TABLE project_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_costs ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON project_payments TO groundup_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON project_costs TO groundup_app;

CREATE POLICY project_payments_select ON project_payments FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY project_payments_insert ON project_payments FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY project_payments_update ON project_payments FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY project_payments_delete ON project_payments FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'));

CREATE POLICY project_costs_select ON project_costs FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY project_costs_insert ON project_costs FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY project_costs_update ON project_costs FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY project_costs_delete ON project_costs FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'));

-- Companies created before this migration get the same starter steps a new
-- company gets (src/services/defaults.js). Existing jobs are left alone.
INSERT INTO status_options (company_id, kind, label, color, sort_order, is_closed)
SELECT c.id, 'step', d.label, '#9aa0a6', d.sort_order, false
  FROM companies c
 CROSS JOIN (VALUES
   ('Permits approved', 0),
   ('Floor delivery', 1),
   ('Construction start', 2),
   ('Fixtures delivery', 3),
   ('Walk-through', 4)
 ) AS d(label, sort_order)
 WHERE NOT EXISTS (SELECT 1 FROM status_options s WHERE s.company_id = c.id AND s.kind = 'step');
