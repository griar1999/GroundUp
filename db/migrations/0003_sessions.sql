-- 0003_sessions.sql
-- Sign-in sessions. One row per browser that has completed sign-in through the
-- login provider (WorkOS). Written and read by src/auth/sessions.js.
--
-- Why our own table instead of trusting a long-lived provider token:
--   * we can sign a browser out after a period of no use (idle timeout),
--   * we can end a session at once (sign-out, lost phone, removed employee),
--   * the two-factor result is recorded once, at sign-in, by our server.
--
-- Security model:
--   * Only the SHA-256 of the cookie value is stored, so a database leak does
--     not hand out working sessions (same approach as invitations.token_hash).
--   * This is not company data, so it has no company_id. It is deliberately NOT
--     granted to groundup_app: request handlers running inside withTenant can
--     never read or forge sessions. Row-level security is enabled with no
--     policies as a second lock in case a grant is added by mistake.
--   * No password, second-factor secret or provider token is stored here.

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  -- Identity as verified by the login provider at sign-in. auth_subject matches
  -- users.auth_subject once the person has signed up or accepted an invitation.
  auth_subject text NOT NULL,
  email text NOT NULL,
  full_name text NOT NULL DEFAULT '',
  -- How the person signed in (provider's name for it, e.g. Password, Passkey)
  -- and whether that sign-in satisfied our two-factor rule. Rows are only ever
  -- created with two_factor = true; the column exists so the rule is visible
  -- in the data and checked again on every request.
  auth_method text NOT NULL,
  two_factor boolean NOT NULL,
  -- The provider's own session id, needed to end the provider session on
  -- sign-out so the next visit asks for credentials again.
  provider_session_id text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  -- Hard limit regardless of activity.
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_subject_idx ON sessions (auth_subject);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
