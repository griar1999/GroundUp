-- 0008_project_money.sql
-- The money side of a job: contract amount and payment status. Read and
-- written by src/services/project-money.js through /api/projects/:id/money
-- and /api/project-money in src/app.js; shown in the Money card on the job
-- screen and as a chip on the board (public/app.js).
--
-- Why a separate table and not two columns on projects: everyone in the
-- company, crew included, can read projects. Money is owner-only unless an
-- owner grants financials.view to a specific person, and row-level security
-- works on whole rows. Keeping money in its own rows means "can see the job"
-- can never leak "can see the money", even through an unfiltered query.
--
-- Units: contract_amount_cents is whole US cents (bigint), never a decimal
-- number of dollars, so sums are exact. The screens convert to dollars.
--
-- One row per job at most (project_id is the primary key). The foreign keys
-- carry company_id for the reason given in 0007: foreign-key checks ignore
-- row-level security.

CREATE TABLE project_money (
  project_id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  -- NULL means "not entered yet", which is different from a $0 contract.
  contract_amount_cents bigint CHECK (contract_amount_cents BETWEEN 0 AND 100000000000),
  payment_status_id uuid,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, payment_status_id) REFERENCES status_options (company_id, id) ON DELETE SET NULL (payment_status_id)
);
CREATE INDEX project_money_company_idx ON project_money (company_id);

ALTER TABLE project_money ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON project_money TO groundup_app;

CREATE POLICY project_money_select ON project_money FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY project_money_insert ON project_money FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY project_money_update ON project_money FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id());
