-- 0001_foundation.sql
-- Foundation schema for GroundUp: companies (tenants), users, memberships with
-- roles, per-company configurable status labels, invitations and the audit log.
--
-- Security model (read this before adding tables):
--   * Every table that holds company data has a company_id column and row-level
--     security (RLS) policies that compare it with the session setting
--     app.company_id. The application sets that value, plus app.user_id and
--     app.role, at the start of each request transaction and then switches to
--     the restricted role groundup_app (see src/db/tenant.js).
--   * The login role that owns these tables bypasses RLS. It is used only for
--     "system" work that has no company yet: signup, session lookup, accepting
--     an invitation, migrations. Everything else must run as groundup_app.
--   * A table with no policy for an operation denies that operation. That is
--     how the audit log is made append-only.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'groundup_app') THEN
    CREATE ROLE groundup_app NOLOGIN;
  END IF;
END
$$;

-- owner: full control incl. money, members, billing. office: money + settings.
-- pm: projects, no company financials. crew: plans and schedules only.
CREATE TYPE member_role AS ENUM ('owner', 'office', 'pm', 'crew');

-- Request context helpers. The second argument "true" makes a missing setting
-- return NULL instead of raising, so a query outside a tenant transaction sees
-- no rows rather than an error that might leak details.
CREATE FUNCTION app_company_id() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.company_id', true), '')::uuid $$;
CREATE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;
CREATE FUNCTION app_role() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.role', true), '') $$;

CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A user is a person, not a company record: one person may belong to several
-- companies. auth_subject is the login provider's stable user id; passwords and
-- second factors live with the provider, never here.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_subject text NOT NULL UNIQUE,
  email text NOT NULL,
  full_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role member_role NOT NULL,
  -- disabled keeps history (audit log, future time and cost records) intact
  -- while blocking sign-in to this company.
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);

-- Per-company labels for the project board. Nothing about a particular
-- contractor's workflow is hardcoded; new companies get editable defaults
-- (see src/services/defaults.js).
CREATE TABLE status_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('phase', 'payment', 'signature', 'delivery')),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 60),
  color text NOT NULL DEFAULT '#9aa0a6' CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  sort_order integer NOT NULL DEFAULT 0,
  -- true marks an end state (e.g. "Completed", "100% Received") so reports can
  -- tell finished work from open work without matching on label text.
  is_closed boolean NOT NULL DEFAULT false,
  UNIQUE (company_id, kind, label)
);

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  email text NOT NULL,
  role member_role NOT NULL,
  -- Only the SHA-256 of the invitation token is stored, so a database leak
  -- does not hand out working invitation links.
  token_hash text NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invitations_company_idx ON invitations (company_id);

CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users(id),
  action text NOT NULL,
  target text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_company_idx ON audit_log (company_id, id DESC);

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE status_options ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

GRANT SELECT, UPDATE ON companies TO groundup_app;
GRANT SELECT, UPDATE ON users TO groundup_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON memberships TO groundup_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON status_options TO groundup_app;
GRANT SELECT, INSERT, DELETE ON invitations TO groundup_app;
-- Append-only: no UPDATE or DELETE grant, and no policy for them either.
GRANT SELECT, INSERT ON audit_log TO groundup_app;

CREATE POLICY companies_select ON companies FOR SELECT TO groundup_app
  USING (id = app_company_id());
CREATE POLICY companies_update ON companies FOR UPDATE TO groundup_app
  USING (id = app_company_id() AND app_role() = 'owner')
  WITH CHECK (id = app_company_id());

-- Everyone in a company can see who else is in it (names on schedules, etc.).
-- Only owners change membership.
CREATE POLICY memberships_select ON memberships FOR SELECT TO groundup_app
  USING (company_id = app_company_id());
CREATE POLICY memberships_insert ON memberships FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_role() = 'owner');
CREATE POLICY memberships_update ON memberships FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_role() = 'owner')
  WITH CHECK (company_id = app_company_id());
CREATE POLICY memberships_delete ON memberships FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_role() = 'owner');

-- A user row is visible to its owner and to people who share the current
-- company. The subquery is itself filtered by memberships_select, so it can
-- only match members of the current company.
CREATE POLICY users_select ON users FOR SELECT TO groundup_app
  USING (
    id = app_user_id()
    OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id)
  );
CREATE POLICY users_update ON users FOR UPDATE TO groundup_app
  USING (id = app_user_id())
  WITH CHECK (id = app_user_id());

CREATE POLICY status_options_select ON status_options FOR SELECT TO groundup_app
  USING (company_id = app_company_id());
CREATE POLICY status_options_insert ON status_options FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_role() IN ('owner', 'office'));
CREATE POLICY status_options_update ON status_options FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_role() IN ('owner', 'office'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY status_options_delete ON status_options FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_role() IN ('owner', 'office'));

CREATE POLICY invitations_select ON invitations FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_role() = 'owner');
CREATE POLICY invitations_insert ON invitations FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_role() = 'owner');
CREATE POLICY invitations_delete ON invitations FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_role() = 'owner');

-- Any member's actions are recorded; only owners read the log.
CREATE POLICY audit_log_insert ON audit_log FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id());
CREATE POLICY audit_log_select ON audit_log FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_role() = 'owner');
