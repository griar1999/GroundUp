-- 0013_attachments_and_job_address.sql
-- Two additions to the job page:
--
--   1. attachments: files (a permit PDF, a delivery photo, a receipt) clipped
--      to one schedule step, one payment or one cost. Shown as the paper clip
--      beside each line; read and written by src/services/attachments.js
--      through /api/projects/:id/attachments and /api/attachments/:id in
--      src/app.js.
--   2. State and ZIP on a job's address (projects.state, projects.zip), read
--      and written by src/services/projects.js.
--
-- Security: a file is as visible as the line it is clipped to.
--   * On a schedule step: anyone who can see the step (so a crew member
--     limited to their own jobs sees only their jobs' files). The policy
--     looks the step up through project_tasks, whose own row-level security
--     applies the job scope from 0012.
--   * On a payment or a cost: money, so financials.view to read and
--     financials.edit to change, exactly like the line itself (0010).
-- Foreign keys carry company_id because foreign-key checks ignore row-level
-- security; removing the line removes its files.
--
-- Files are kept in the row as base64 text, like signed documents in 0011,
-- and capped at 5 MB by the service (size_bytes is the decoded size).

ALTER TABLE projects ADD COLUMN state text NOT NULL DEFAULT '' CHECK (length(state) <= 40);
ALTER TABLE projects ADD COLUMN zip text NOT NULL DEFAULT '' CHECK (length(zip) <= 12);

-- The composite foreign keys below need (company_id, id) to be unique on each parent.
ALTER TABLE project_tasks ADD CONSTRAINT project_tasks_company_id_key UNIQUE (company_id, id);
ALTER TABLE project_payments ADD CONSTRAINT project_payments_company_id_key UNIQUE (company_id, id);
ALTER TABLE project_costs ADD CONSTRAINT project_costs_company_id_key UNIQUE (company_id, id);

CREATE TABLE attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  -- Exactly one of these says which line the file is clipped to.
  task_id uuid,
  payment_id uuid,
  cost_id uuid,
  file_name text NOT NULL CHECK (length(btrim(file_name)) BETWEEN 1 AND 200),
  -- Decided by the server from the file's first bytes, never taken from the browser.
  mime text NOT NULL CHECK (mime IN ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  file_base64 text NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(task_id, payment_id, cost_id) = 1),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, task_id) REFERENCES project_tasks (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, payment_id) REFERENCES project_payments (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, cost_id) REFERENCES project_costs (company_id, id) ON DELETE CASCADE
);
CREATE INDEX attachments_project_idx ON attachments (project_id);

ALTER TABLE attachments ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON attachments TO groundup_app;

CREATE POLICY attachments_select ON attachments FOR SELECT TO groundup_app
  USING (
    company_id = app_company_id()
    AND CASE
      WHEN task_id IS NOT NULL THEN app_can('projects.view') AND EXISTS (SELECT 1 FROM project_tasks t WHERE t.id = attachments.task_id)
      ELSE app_can('financials.view')
    END
  );
CREATE POLICY attachments_insert ON attachments FOR INSERT TO groundup_app
  WITH CHECK (
    company_id = app_company_id()
    AND CASE WHEN task_id IS NOT NULL THEN app_can('projects.edit') ELSE app_can('financials.edit') END
  );
CREATE POLICY attachments_delete ON attachments FOR DELETE TO groundup_app
  USING (
    company_id = app_company_id()
    AND CASE WHEN task_id IS NOT NULL THEN app_can('projects.edit') ELSE app_can('financials.edit') END
  );
