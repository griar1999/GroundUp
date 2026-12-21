-- 0074_sub_payments.sql
-- Subcontracts made without a bid, and payments to subs (owner, 2026-12-21: "add subcontractor cost and payments").
-- Written and read by src/services/subpay.js through /api/projects/:id/subcontracts, /api/subcontracts/:id and
-- /api/subcontracts/:id/payments (src/app.js); shown on a job's Subs tab, the subcontract's own page and a sub's
-- Payments tab (public/app.js). Job costs count the payments once (src/services/ledger.js, source 'sub').
--
-- Rules:
--   * A subcontract either comes from a bid award (package_id set, scope items from the bid) or is added directly
--     (package_id empty, its trade and scope typed in).
--   * retainage_pct: the share held back from each payment until the work is accepted (0 = none). A payment row
--     records the cash paid (amount_cents) and the retainage held back from it (retainage_cents); a release pays
--     held retainage out (release = true, retainage_cents 0).
--   * Paid = all cash paid; retainage held = retainage held back minus releases; left to pay = subcontract plus
--     change orders minus paid. Amounts are cents.
--   * A payment is not linked to a register check by id (the register is re-read from Google Sheets); job costs
--     match it to the check by job, amount and date instead, so the same money is never counted twice.
--   * Money people only, like subcontracts: financials.view to read, financials.edit to change.

ALTER TABLE subcontracts ALTER COLUMN package_id DROP NOT NULL;
ALTER TABLE subcontracts DROP CONSTRAINT IF EXISTS subcontracts_item_keys_check;
ALTER TABLE subcontracts ADD CONSTRAINT subcontracts_item_keys_check
  CHECK (cardinality(item_keys) <= 60 AND (package_id IS NULL OR cardinality(item_keys) >= 1));
ALTER TABLE subcontracts
  ADD COLUMN trade text NOT NULL DEFAULT '' CHECK (length(trade) <= 80),
  ADD COLUMN scope_text text NOT NULL DEFAULT '' CHECK (length(scope_text) <= 4000),
  ADD COLUMN retainage_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (retainage_pct BETWEEN 0 AND 50);

CREATE TABLE subcontract_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  subcontract_id uuid NOT NULL,
  paid_on date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000000),
  retainage_cents bigint NOT NULL DEFAULT 0 CHECK (retainage_cents BETWEEN 0 AND 100000000000),
  release boolean NOT NULL DEFAULT false,
  method text NOT NULL DEFAULT 'check' CHECK (method IN ('check', 'ach', 'card', 'cash', 'other')),
  -- Check number or confirmation number.
  reference text NOT NULL DEFAULT '' CHECK (length(reference) <= 40),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT release OR retainage_cents = 0),
  FOREIGN KEY (company_id, subcontract_id) REFERENCES subcontracts (company_id, id) ON DELETE CASCADE
);
CREATE INDEX subcontract_payments_sub_idx ON subcontract_payments (subcontract_id, paid_on);

ALTER TABLE subcontract_payments ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON subcontract_payments TO groundup_app;
CREATE POLICY subcontract_payments_select ON subcontract_payments FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY subcontract_payments_write ON subcontract_payments FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
