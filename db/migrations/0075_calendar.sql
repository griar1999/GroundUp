-- 0075_calendar.sql
-- The calendar's own events and everyone's reminders (owner, 2026-12-21: "anything with a date within Tectura in the
-- calendar, with reminder, and ability to add events, reminders, and attach jobs"). Written and read by
-- src/services/calendar.js through /api/calendar, /api/calendar/events and /api/calendar/reminders (src/app.js);
-- shown on Jobs > Calendar and Home (public/app.js); copied to each person's Tectura calendar in Google
-- (src/services/gcal.js); reminders sent by the 15-minute cron (src/worker.js).
--
-- Rules:
--   * An event belongs to the person who added it. visibility 'me': only they see it; 'company': everyone who can see
--     jobs sees it. An event attached to a job is seen only by people who can see that job.
--   * Times are Pacific wall-clock times, like every Tectura day. An all-day event has no times; a timed one has a
--     start time (end time optional). ends_on is the last day (same as starts_on for a one-day event).
--   * Anyone who sees a company event and may edit jobs (projects.edit) may change it; a 'me' event only its owner.
--   * A reminder is one person's, on one calendar item: item_key is "<kind>:<uuid>" (an event, a job step, an
--     invoice, a bid...; the kinds are listed in src/services/calendar.js). minutes_before counts back from the item's
--     time (all-day items: from 9:00 AM that day). channels: text, email, app (Home in Tectura) are sent by Tectura;
--     google is an alert on the copy in their own Google calendar, which their phone shows. fired_for keeps the moment it was sent
--     for, so a reminder whose item moves to a new date is sent again for the new date. Nobody sees another person's
--     reminders.

CREATE TABLE calendar_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  all_day boolean NOT NULL DEFAULT false,
  start_time time,
  end_time time,
  location text NOT NULL DEFAULT '' CHECK (length(location) <= 300),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  project_id uuid,
  visibility text NOT NULL DEFAULT 'me' CHECK (visibility IN ('me', 'company')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on AND ends_on <= starts_on + 366),
  CHECK (all_day = (start_time IS NULL)),
  CHECK (end_time IS NULL OR start_time IS NOT NULL),
  CHECK (end_time IS NULL OR ends_on > starts_on OR end_time > start_time),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE SET NULL (project_id)
);
CREATE INDEX calendar_events_days_idx ON calendar_events (company_id, starts_on, ends_on);

ALTER TABLE calendar_events ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON calendar_events TO groundup_app;
CREATE POLICY calendar_events_select ON calendar_events FOR SELECT TO groundup_app
  USING (
    company_id = app_company_id() AND app_can('projects.view')
    AND (created_by = app_user_id() OR visibility = 'company')
    AND (project_id IS NULL OR app_sees_all_jobs() OR EXISTS (SELECT 1 FROM projects p WHERE p.id = calendar_events.project_id))
  );
CREATE POLICY calendar_events_insert ON calendar_events FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('projects.view') AND created_by = app_user_id());
CREATE POLICY calendar_events_update ON calendar_events FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND (created_by = app_user_id() OR (visibility = 'company' AND app_can('projects.edit'))))
  WITH CHECK (company_id = app_company_id() AND (created_by = app_user_id() OR (visibility = 'company' AND app_can('projects.edit'))));
CREATE POLICY calendar_events_delete ON calendar_events FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND (created_by = app_user_id() OR (visibility = 'company' AND app_can('projects.edit'))));

CREATE TABLE calendar_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_key text NOT NULL CHECK (item_key ~ '^[a-z_]{2,20}:[0-9a-f-]{36}$'),
  minutes_before integer NOT NULL CHECK (minutes_before BETWEEN 0 AND 40320),
  channels text[] NOT NULL DEFAULT '{app}' CHECK (channels <@ ARRAY['text', 'email', 'app', 'google']::text[]),
  fired_for timestamptz,
  -- The fired_for of the in-app reminder the person closed on Home (shown again if it goes off for a new date).
  dismissed_for timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calendar_reminders_user_idx ON calendar_reminders (company_id, user_id, item_key);

ALTER TABLE calendar_reminders ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON calendar_reminders TO groundup_app;
CREATE POLICY calendar_reminders_own ON calendar_reminders FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND user_id = app_user_id())
  WITH CHECK (company_id = app_company_id() AND user_id = app_user_id());
