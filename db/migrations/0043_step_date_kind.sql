-- 0043_step_date_kind.sql
-- A step's date is one of two kinds (decided by the owner, 2026-12-06):
--   * 'due'    a reminder or deadline: it shows on the Dashboard, turns Late
--              when the day passes, and can send text alerts
--   * 'noted'  the day something happened or was written down: shown on the
--              step as information only; never late, never on the Dashboard,
--              no alerts
-- Read and written by src/services/projects.js (the Schedule tab of a job);
-- the Monday.com import (src/services/monday.js) brings past dates in as
-- 'noted', because on the board they recorded when a note was made.
--
-- One-time clean-up, approved by the owner: every open step whose date had
-- already passed becomes 'noted'. Those dates came from the board as note
-- dates and were wrongly showing as Late. "Passed" is by the Pacific day,
-- the company's own. A step really missed can be switched back by hand.

ALTER TABLE project_tasks ADD COLUMN date_kind text NOT NULL DEFAULT 'due' CHECK (date_kind IN ('due', 'noted'));

UPDATE project_tasks SET date_kind = 'noted'
 WHERE NOT is_done AND due_date IS NOT NULL AND due_date < (now() AT TIME ZONE 'America/Los_Angeles')::date;
