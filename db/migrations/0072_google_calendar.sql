-- 0072_google_calendar.sql
-- Google Calendar, both ways (owner, 2026-12-21: "Connect google calendar"; approved migration 0072). Like Gmail it is
-- personal: each person connects their own Google Calendar under Settings > Connections (src/services/gcal.js).
--   * connections.provider may now be 'gcal'.
--   * A personal connection (user_id set) is Gmail or Google Calendar; every other connection is the company's.
-- Nothing else changes: the calendar Tectura makes in the person's Google account, and the events in it, are kept in
-- Google (the events carry the step's own id), so no new table is needed.

ALTER TABLE connections DROP CONSTRAINT connections_provider_check;
ALTER TABLE connections ADD CONSTRAINT connections_provider_check CHECK (provider IN ('dropbox', 'box', 'gdrive', 'monday', 'gmail', 'gcal', 'quickbooks', 'plaid'));

-- The unnamed "only Gmail is personal" rule from 0027, found by what it says rather than by a generated name.
DO $$
DECLARE rule text;
BEGIN
  FOR rule IN SELECT conname FROM pg_constraint WHERE conrelid = 'connections'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%user_id IS NOT NULL%' AND pg_get_constraintdef(oid) LIKE '%gmail%' LOOP
    EXECUTE format('ALTER TABLE connections DROP CONSTRAINT %I', rule);
  END LOOP;
END $$;
ALTER TABLE connections ADD CONSTRAINT connections_personal_check CHECK ((provider IN ('gmail', 'gcal')) = (user_id IS NOT NULL));
