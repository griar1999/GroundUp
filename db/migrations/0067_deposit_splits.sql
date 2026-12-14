-- 0067_deposit_splits.sql
-- One bank line split across jobs (owner, 2026-12-14: "split a deposit between two jobs"). A deposit can pay for
-- more than one job (one client check covering two stores); each row here is one job's share of the line, in cents.
-- The shares of a line always add up to the line's amount (checked in src/services/reconcile.js setLine, which
-- replaces all of a line's shares at once). A line with shares counts as explained, like a line with a job.
--
-- Like recon_lines.project_id, a share explains where money came from; it does not record a payment on the job
-- (that is Record Payment or QuickBooks). Read by the Statement screen, Money > Identify and the month-end list
-- (src/services/reconcile.js, src/services/accounting.js). Money people only: viewing needs financials.view,
-- changing needs financials.edit, and the database checks it too (row-level security below).

CREATE TABLE recon_line_splits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  line_id uuid NOT NULL,
  project_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents <> 0),
  position integer NOT NULL DEFAULT 0,
  FOREIGN KEY (company_id, line_id) REFERENCES recon_lines (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id)
);
CREATE INDEX recon_line_splits_line_idx ON recon_line_splits (line_id, position);

ALTER TABLE recon_line_splits ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON recon_line_splits TO groundup_app;
CREATE POLICY recon_line_splits_select ON recon_line_splits FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY recon_line_splits_write ON recon_line_splits FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
