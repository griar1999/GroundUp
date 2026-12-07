-- 0050_reader_usage.sql
-- What reading receipts has cost each day. Every photo sent to the receipt reader
-- (src/services/receipts.js, /api/supplier-receipts/scan and /api/attachments/:id/scan)
-- is paid for on Metivo's one Anthropic account, so the server keeps a running total
-- per company and Pacific day and refuses further reads once the day's total across
-- all companies reaches the cap (READER_DAILY_CAP_USD, 25 unless set).
--
-- cost_micros: millionths of a dollar, estimated from the token counts the API reports.
-- Security: only the server writes or reads this (as the owning role). Row-level security is on with no
-- policy for the app role, so no signed-in person can see or change it.

CREATE TABLE reader_usage (
  company_id  uuid   NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  day         date   NOT NULL,
  reads       int    NOT NULL DEFAULT 0,
  cost_micros bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, day)
);
CREATE INDEX reader_usage_day_idx ON reader_usage (day);
ALTER TABLE reader_usage ENABLE ROW LEVEL SECURITY;
