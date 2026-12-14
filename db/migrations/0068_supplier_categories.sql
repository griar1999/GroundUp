-- 0068_supplier_categories.sql
-- A supplier's category chosen by a person (owner, 2026-12-14: "add categories to suppliers, i.e. Hotels (all the
-- hotels), Permit Fees (all the jurisdictions, City and Fire Dept) etc."). Every supplier gets a category on its own
-- (src/services/supplier-categories.js: from its name and the categories its card charges are filed under); a row
-- here only records where a person moved one, and wins. supplier_key is the supplier's name reduced to letters and
-- digits, the same key the Suppliers list groups by (src/services/receipts.js keyOf), so spelling differences on
-- receipts do not matter. Written by PUT /api/suppliers/category; money people only, and the database checks it too.

CREATE TABLE supplier_categories (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  supplier_key text NOT NULL CHECK (length(supplier_key) BETWEEN 1 AND 200),
  category text NOT NULL CHECK (length(category) BETWEEN 1 AND 60),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, supplier_key)
);

ALTER TABLE supplier_categories ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_categories TO groundup_app;
CREATE POLICY supplier_categories_select ON supplier_categories FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY supplier_categories_write ON supplier_categories FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
