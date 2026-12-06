-- 0048_receipts_and_items.sql
-- What a supplier's receipt says, line by line, so the company can see what
-- each item cost and where, and put individual items on a change order.
--   * receipts       one receipt: supplier, day, total and tax, tied to the
--                    photo it was read from and to the cost or check it proves
--   * receipt_lines  each item on it: description, quantity, unit price
-- The Items directory and the Suppliers list are not tables: they are these
-- lines grouped by item and by supplier (src/services/receipts.js), so they
-- build themselves and can never drift from the receipts.
--
-- A receipt is read from its photo by an AI service and then checked by a
-- person; only what the person saves is stored here.
--
-- Change orders made from receipt items: the change-order line
-- (project_payments) keeps its items and the markup it was priced with, and
-- each receipt line remembers the change order that billed it (payment_id),
-- so an item is never billed twice. The client is shown each item at its
-- marked-up price; the markup itself is never shown to them.
--
-- Security: receipts are money, so they follow checks (0017): financials.view
-- to read, financials.edit to write. Crew never receive them.
-- Units: amounts are whole US cents; quantities may be fractional (2.5 boxes).

CREATE TABLE receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- NULL = not for a job (overhead).
  project_id uuid,
  -- The cost or check this receipt proves, and the photo it was read from. Removing any of them leaves the receipt.
  cost_id uuid REFERENCES project_costs(id) ON DELETE SET NULL,
  check_id uuid REFERENCES checks(id) ON DELETE SET NULL,
  attachment_id uuid REFERENCES attachments(id) ON DELETE SET NULL,
  supplier text NOT NULL CHECK (length(btrim(supplier)) BETWEEN 1 AND 120),
  receipt_date date NOT NULL,
  total_cents bigint NOT NULL CHECK (total_cents BETWEEN 0 AND 100000000000),
  tax_cents bigint NOT NULL DEFAULT 0 CHECK (tax_cents BETWEEN 0 AND 100000000000),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id)
);
CREATE INDEX receipts_company_date_idx ON receipts (company_id, receipt_date DESC);
CREATE INDEX receipts_project_idx ON receipts (project_id);

CREATE TABLE receipt_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  receipt_id uuid NOT NULL,
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 200),
  qty numeric(10, 3) NOT NULL DEFAULT 1 CHECK (qty > 0 AND qty <= 100000),
  -- What one of them cost, before tax and before any markup.
  unit_cents bigint NOT NULL CHECK (unit_cents BETWEEN 0 AND 100000000000),
  sort_order integer NOT NULL DEFAULT 0,
  -- The change-order line that billed this item to the client; NULL = not billed yet.
  payment_id uuid REFERENCES project_payments(id) ON DELETE SET NULL,
  FOREIGN KEY (company_id, receipt_id) REFERENCES receipts (company_id, id) ON DELETE CASCADE
);
CREATE INDEX receipt_lines_receipt_idx ON receipt_lines (receipt_id);
CREATE INDEX receipt_lines_item_idx ON receipt_lines (company_id, lower(description));

ALTER TABLE receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_lines ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON receipts, receipt_lines TO groundup_app;
CREATE POLICY receipts_select ON receipts FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY receipts_insert ON receipts FOR INSERT TO groundup_app WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY receipts_update ON receipts FOR UPDATE TO groundup_app USING (company_id = app_company_id() AND app_can('financials.edit')) WITH CHECK (company_id = app_company_id());
CREATE POLICY receipts_delete ON receipts FOR DELETE TO groundup_app USING (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY receipt_lines_select ON receipt_lines FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY receipt_lines_insert ON receipt_lines FOR INSERT TO groundup_app WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
CREATE POLICY receipt_lines_update ON receipt_lines FOR UPDATE TO groundup_app USING (company_id = app_company_id() AND app_can('financials.edit')) WITH CHECK (company_id = app_company_id());
CREATE POLICY receipt_lines_delete ON receipt_lines FOR DELETE TO groundup_app USING (company_id = app_company_id() AND app_can('financials.edit'));

-- A change order priced from receipt items: [{ description, qty, rateCents, costCents }] where rateCents is what
-- the client is charged for one (cost plus markup) and costCents what one cost. NULL = a change order typed as one amount.
ALTER TABLE project_payments ADD COLUMN items jsonb CHECK (items IS NULL OR jsonb_typeof(items) = 'array');
ALTER TABLE project_payments ADD COLUMN markup_percent numeric(5, 2) CHECK (markup_percent BETWEEN 0 AND 500);

-- The markup the company usually adds to materials on a change order; each change order can use another.
ALTER TABLE companies ADD COLUMN markup_percent numeric(5, 2) NOT NULL DEFAULT 10 CHECK (markup_percent BETWEEN 0 AND 500);
GRANT UPDATE (markup_percent) ON companies TO groundup_app;
