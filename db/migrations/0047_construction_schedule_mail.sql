-- 0047_construction_schedule_mail.sql
-- One more e-mail occasion a company can word for itself (Settings > Templates):
-- the construction schedule sent ahead of a job. Six weeks before a job's
-- construction date Metivo writes this e-mail for the job and leaves it in the
-- company mailbox's drafts for a person to check and send
-- (src/services/schedulemail.js, run once a day from src/worker.js).
--
-- Starter wording for the companies that already exist. Keep it in step with
-- STARTER_TEMPLATES in src/services/defaults.js.

ALTER TABLE templates DROP CONSTRAINT templates_slot_check;
ALTER TABLE templates ADD CONSTRAINT templates_slot_check CHECK (slot IN ('signature_request', 'invoice', 'milestone_reminder', 'construction_schedule'));

INSERT INTO templates (company_id, kind, name, slot, subject, body, is_starter)
SELECT c.id, 'message', 'Construction schedule', 'construction_schedule',
       '{{Job number}} - Construction Schedule - Date {{Start date}}',
       E'Hello Team,\n\nConstruction at {{Job name}} is scheduled to begin {{Start}}.\n\nDeliveries:\nFlooring: {{Floor delivery}}\nFixtures: {{Fixture delivery}}\n\nPlease acknowledge receipt of this email.\n\nThank you,\n{{Company}}',
       true
  FROM companies c ORDER BY c.id;
