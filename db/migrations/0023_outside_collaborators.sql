-- 0023_outside_collaborators.sql
-- Outside collaborators: an architect, subcontractor or owner's rep invited
-- to one job (and later put on others) without becoming part of the company.
-- Read and written by src/services/members.js (invitations, role) and
-- src/services/projects.js (job assignments); the role's permissions are in
-- src/permissions.js. Shown on the Team screen and a job's Crew card
-- (public/app.js).
--
-- What a guest can do: see the jobs they are put on, with schedule, job
-- files and site contacts, and add files to steps, exactly like a crew
-- member limited to assigned jobs. What a guest never gets:
--   * other jobs: their job scope is always 'assigned', whatever is stored
--     (src/services/companies.js decides it from the role);
--   * money, documents, settings, the audit log: they hold none of those
--     permissions and cannot be granted any;
--   * the team list: the policy below shows a guest only their own
--     membership, so even a query that forgets to filter cannot list the
--     company's people to an outsider.
--
-- The new enum value is only added here, never used: Postgres does not allow
-- a value to be used in the transaction that adds it. app_role() is text, so
-- the policy compares text and is unaffected.

ALTER TYPE member_role ADD VALUE IF NOT EXISTS 'guest';

-- The job a guest is invited to; they are put on it when they accept.
ALTER TABLE invitations
  ADD COLUMN project_id uuid,
  ADD FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE;

DROP POLICY memberships_select ON memberships;
CREATE POLICY memberships_select ON memberships FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND (coalesce(app_role(), 'guest') <> 'guest' OR user_id = app_user_id()));
