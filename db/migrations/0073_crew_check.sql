-- 0073_crew_check.sql
-- The morning crew check (owner, 2026-12-21, after ProBlu's "Morning crew check"): on the days and at the time a
-- company picks, each foreman it chose gets a text asking which crew members are on site today; their replies
-- come back through Twilio and are kept here. Written and read by src/services/crewcheck.js; the routine is set
-- up under Settings > Morning crew check and answers show there and on each job (public/app.js), through
-- /api/crew-check and /api/projects/:id/crew-answers in src/app.js.
--
-- Rules:
--   * companies.crew_check holds the routine: { on, days (1 = Monday .. 7 = Sunday), time ('HH:MM', Pacific),
--     question, to (the foremen's user ids) }. Empty means off.
--   * The texts themselves are recorded in sms_log (kind 'crew_check'), once per foreman and day, under the same
--     rules as every other text: a mobile number on file and the person's texting switch on.
--   * A reply is kept word for word (it is the crew report itself), with the crew members whose names it
--     mentions and the jobs the foreman was on that day. Only the server's own path writes it.

ALTER TABLE companies ADD COLUMN crew_check jsonb NOT NULL DEFAULT '{}';
GRANT UPDATE (crew_check) ON companies TO groundup_app;

CREATE TABLE crew_check_answers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- The foreman who answered (their user id).
  user_id uuid NOT NULL,
  -- The Pacific calendar day it answers for.
  day date NOT NULL,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1600),
  -- Crew members named in the reply (user ids), and the jobs the foreman was on that day.
  on_site uuid[] NOT NULL DEFAULT '{}',
  project_ids uuid[] NOT NULL DEFAULT '{}',
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crew_check_answers_day_idx ON crew_check_answers (company_id, day DESC);

ALTER TABLE crew_check_answers ENABLE ROW LEVEL SECURITY;
-- Read by the people who run jobs, like the texts sent; written only by the server's own path.
GRANT SELECT ON crew_check_answers TO groundup_app;
CREATE POLICY crew_check_answers_select ON crew_check_answers FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit'));
