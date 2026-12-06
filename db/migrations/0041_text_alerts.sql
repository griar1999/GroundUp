-- 0041_text_alerts.sql
-- Text message alerts to crew and clients (sent through Twilio by
-- src/services/sms.js): who may be texted, which alerts a company has on, and
-- a record of every text.
-- Used by /api/settings/texts, /api/members, /api/clients and
-- /api/projects/:id/texts in src/app.js; shown under Settings, Team, the
-- client form and the job's "Texts sent" card (public/app.js).
--
-- Rules:
--   * Nobody is texted unless a mobile number is on file AND texting was
--     switched on for that person (sms_ok): a text needs the receiver's
--     agreement. Off by default. When someone replies STOP, Twilio refuses
--     further texts and the service switches sms_ok off.
--   * Which alerts go out is the company's choice (companies.sms_alerts,
--     one true/false per alert; a missing one counts as on).
--   * sms_log keeps what was sent, to whom (by record, with only the last
--     four digits of the number) and whether it went: never the wording
--     beyond the alert's kind. Its dedupe_key makes each alert go out once.

ALTER TABLE memberships
  ADD COLUMN mobile text NOT NULL DEFAULT '' CHECK (length(mobile) <= 40),
  ADD COLUMN sms_ok boolean NOT NULL DEFAULT false;
ALTER TABLE clients
  ADD COLUMN mobile text NOT NULL DEFAULT '' CHECK (length(mobile) <= 40),
  ADD COLUMN sms_ok boolean NOT NULL DEFAULT false;
ALTER TABLE companies ADD COLUMN sms_alerts jsonb NOT NULL DEFAULT '{}';
GRANT UPDATE (sms_alerts) ON companies TO groundup_app;

CREATE TABLE sms_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid,
  -- Which alert: crew_assigned, crew_start_7, crew_start_1, schedule_set,
  -- construction_start, delivery_scheduled, delivery_tomorrow, invoice_sent,
  -- invoice_due, payment_received.
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 40),
  recipient_kind text NOT NULL CHECK (recipient_kind IN ('crew', 'client')),
  -- The member's user id, or the client's id.
  recipient_id uuid NOT NULL,
  recipient_name text NOT NULL DEFAULT '' CHECK (length(recipient_name) <= 200),
  to_last4 text NOT NULL DEFAULT '' CHECK (length(to_last4) <= 4),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  -- Twilio's error number when it refused the text; no message text.
  error_code text NOT NULL DEFAULT '' CHECK (length(error_code) <= 20),
  -- One alert, one recipient, one occasion: the same key is never sent twice.
  dedupe_key text NOT NULL CHECK (length(dedupe_key) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, dedupe_key),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE SET NULL (project_id)
);
CREATE INDEX sms_log_project_idx ON sms_log (project_id, created_at DESC);

ALTER TABLE sms_log ENABLE ROW LEVEL SECURITY;
-- Read by the people who run jobs; written only by the server's own path.
GRANT SELECT ON sms_log TO groundup_app;
CREATE POLICY sms_log_select ON sms_log FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit'));
