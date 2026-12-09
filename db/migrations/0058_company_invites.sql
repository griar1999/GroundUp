-- 0058_company_invites.sql
-- One-time "start your own company" invitations (owner, 2026-12-09: a friend should be able to try Tectura in a
-- company of his own while sign-up stays closed to everyone else). The platform admin enters the person's e-mail and
-- mobile on the Tectura admin screen (/api/admin/company-invites, src/services/company-invites.js); that person may
-- then sign up and make exactly one new company (POST /api/signup, src/services/companies.js), which uses the row up.
-- Before they have any company, their first text sign-in code goes to the mobile here (src/auth/routes.js).
--
-- Matched on the e-mail the sign-in service has confirmed, like company invitations (0001), so no secret link is
-- needed: the sign-up page itself is the link. Only the server reaches this table, as the table owner (withSystem);
-- the app role gets no grant, and row-level security with no policies refuses it anyway.

CREATE TABLE company_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  mobile text NOT NULL DEFAULT '' CHECK (length(mobile) <= 40),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  -- The company made with it, kept for the admin's record.
  company_id uuid REFERENCES companies(id) ON DELETE SET NULL
);
CREATE INDEX company_invites_email_idx ON company_invites (lower(email)) WHERE used_at IS NULL;
ALTER TABLE company_invites ENABLE ROW LEVEL SECURITY;
