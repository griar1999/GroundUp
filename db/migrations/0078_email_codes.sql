-- 0078_email_codes.sql
-- Sign-in codes by e-mail (owner, 2026-12-22: "I want the 2FA via authenticator app to be an option, not a
-- requirement - code can be text to email or cell phone within the profile").
-- Read and written only by src/auth/sessions.js (setPendingCode, checkPendingCode) for the sign-in code page in
-- src/auth/routes.js. Texted codes are kept and checked by Twilio Verify, so they need none of this.
--
-- Rules:
--   * Only a waiting sign-in (two_factor = false, 10 minutes) ever has a code. The code is stored as the sha256 of
--     the waiting token plus the code, never the code itself, so the table alone does not reveal it.
--   * code_tries counts wrong answers; after 5 the code is spent and the person starts over (stops guessing).

ALTER TABLE sessions ADD COLUMN code_hash text NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN code_tries integer NOT NULL DEFAULT 0;
