-- 0066_void_checks_and_reviews.sql
-- Two things for the forensic review of money out (owner, 2026-12-13):
--
-- 1. A check can be voided. checks.voided_on is the day it was marked void (empty = a live check). A voided check
--    stays in the register for the record but counts nowhere: not as money out, not on a job, not as outstanding.
--    A voided check the bank still shows cleared is flagged (src/services/accounting.js). Written by PATCH
--    /api/checks/:id { voided } (src/services/checks.js).
--
-- 2. money_reviews: a pair of payments a person looked at and found are NOT the same payment twice, with a note
--    ("two crew, same rate", "two rooms"). Money out's "Possible duplicate" flag (src/services/ledger.js
--    markDuplicates) skips a pair once it is here, so it never comes back. pair_key names the two payments in a way
--    that survives the Google Sheet re-reading the labor and AMEX tabs (those rows get new ids each read): a check,
--    typed cost or QuickBooks line by its id, a labor or AMEX row by its date, payee and amount. Written by
--    POST/DELETE /api/money/reviews; money people only, and the database checks it too.

ALTER TABLE checks ADD COLUMN voided_on date;

CREATE TABLE money_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  pair_key text NOT NULL CHECK (length(pair_key) BETWEEN 3 AND 600),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  -- What the two payments were when reviewed, so the list reads without them (the rows may change or go).
  summary text NOT NULL DEFAULT '' CHECK (length(summary) <= 500),
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, pair_key)
);

ALTER TABLE money_reviews ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON money_reviews TO groundup_app;
CREATE POLICY money_reviews_select ON money_reviews FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY money_reviews_insert ON money_reviews FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY money_reviews_update ON money_reviews FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY money_reviews_delete ON money_reviews FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'));
