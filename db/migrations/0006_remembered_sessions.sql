-- 0006_remembered_sessions.sql
-- "Keep me signed in on this device" (the tick box on the welcome screen in
-- public/app.js; /auth/login?remember=1 in src/auth/routes.js; lifetimes in
-- src/auth/sessions.js).
--
-- Until now every session shared one idle limit (8 hours). A remembered
-- session needs a longer one, so the limit is stored per session. Existing
-- rows keep the 8-hour default. Two-factor is still checked at every sign-in;
-- this only changes how long a completed sign-in lasts on one browser.

ALTER TABLE sessions
  ADD COLUMN idle_timeout_seconds integer NOT NULL DEFAULT 28800
    CHECK (idle_timeout_seconds BETWEEN 60 AND 2592000);
