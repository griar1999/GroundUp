-- 0077_sub_texts.sql
-- Subcontractors get the team's text alerts (owner, 2026-12-22: "Sub-Contractors also need to be included in the
-- Send Text message updates, they are considered part of the team").
-- Read and written by src/services/subs.js (the sub's form: Text alerts switch) and src/services/sms.js (notify:
-- the crew alerts also go to the subs with a subcontract on the job; a STOP reply turns the switch off).
--
-- Rules:
--   * sms_ok is the sub's agreement to take texts, as memberships.sms_ok and clients.sms_ok are: off until the office
--     turns it on for a sub who agreed. Texts go to the sub's phone on file.
--   * sms_log records a sub's texts as recipient_kind 'sub'.

ALTER TABLE subs ADD COLUMN sms_ok boolean NOT NULL DEFAULT false;

ALTER TABLE sms_log DROP CONSTRAINT sms_log_recipient_kind_check;
ALTER TABLE sms_log ADD CONSTRAINT sms_log_recipient_kind_check CHECK (recipient_kind IN ('crew', 'client', 'sub'));
