-- 0062_signin_mobile.sql
-- The mobile number a person has proved is theirs by signing in with a code texted to it (security review,
-- 2026-12-10). Once set, sign-in codes go only to this number: a company owner changing the Team profile mobile, or
-- another company inviting the same e-mail with a different number, no longer decides where someone's second factor
-- is sent. Written by src/auth/routes.js the first time a texted code is accepted (as the system: the person may not
-- belong to any company yet), read when choosing where to text the next code. Empty until then.
-- The application role has no grant to change it (0001 grants UPDATE on users' email and full_name only).

ALTER TABLE users ADD COLUMN signin_mobile text NOT NULL DEFAULT '' CHECK (length(signin_mobile) <= 20);
