-- 0002_permission_grants.sql
-- Lets an owner hand individual permissions to individual people.
--
-- Business rule: only owners see company money by default. An owner can grant
-- extra permissions (for example "see financials") to a specific member such as
-- a bookkeeper, officer or manager, and give them a job title. The list of
-- permissions that may be granted is GRANTABLE in src/permissions.js.
--
-- The server works out each request's effective permissions (role defaults plus
-- grants) and passes them to the database as app.permissions, so the policies
-- below follow the same rules as the API.

ALTER TABLE memberships
  ADD COLUMN title text NOT NULL DEFAULT '' CHECK (length(title) <= 60),
  ADD COLUMN granted_permissions text[] NOT NULL DEFAULT '{}';

CREATE FUNCTION app_can(permission text) RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT permission = ANY (string_to_array(coalesce(current_setting('app.permissions', true), ''), ',')) $$;

DROP POLICY status_options_insert ON status_options;
DROP POLICY status_options_update ON status_options;
DROP POLICY status_options_delete ON status_options;
CREATE POLICY status_options_insert ON status_options FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage'));
CREATE POLICY status_options_update ON status_options FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY status_options_delete ON status_options FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'));

DROP POLICY audit_log_select ON audit_log;
CREATE POLICY audit_log_select ON audit_log FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('audit.view'));

-- Membership, invitation and company-profile changes stay owner-only
-- (policies in 0001). Granting permissions is itself a membership change, so a
-- person can never grant themselves or anyone else more access.
