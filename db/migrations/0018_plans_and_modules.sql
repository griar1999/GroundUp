-- 0018_plans_and_modules.sql
-- Plans, modules and the GroundUp admin (src/modules.js, src/services/plans.js,
-- the /api/admin routes and /api/modules in src/app.js).
--
-- Three levels of control:
--   * GroundUp (the platform) defines plans. A plan is a name, a price and the
--     list of modules it includes. Each company is on exactly one plan.
--   * A company's owner may switch off modules the plan includes
--     (companies.modules_off). Billing follows the plan, not the switches.
--   * Crew access is unchanged (roles, grants, job scope).
--
-- Module keys are listed in src/modules.js; the CHECKs below repeat that list
-- so a typo can never be stored.
--
-- Security:
--   * plans holds no company data, so it has no row-level security; company
--     sessions may read it (to show which plan unlocks a module) but never
--     change it.
--   * A company session must not be able to move itself to another plan. The
--     blanket UPDATE grant on companies is replaced by a column list that
--     leaves plan_id out, so even a buggy query cannot do it.
--   * users.is_platform_admin marks the GroundUp admin. It is set by hand in
--     the database, never by the application, and the app role cannot write it.

CREATE TABLE plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  -- Monthly price in cents; NULL until the admin sets one.
  price_cents bigint CHECK (price_cents IS NULL OR price_cents BETWEEN 0 AND 100000000),
  modules text[] NOT NULL DEFAULT '{}'
    CHECK (modules <@ ARRAY['documents','payments','checks','invoicing','alerts','email','quickbooks','bankfeed']),
  sort_order int NOT NULL DEFAULT 0,
  -- The plan a newly signed-up company starts on. Exactly one row.
  is_default boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX plans_one_default ON plans (is_default) WHERE is_default;
GRANT SELECT ON plans TO groundup_app;

-- Starting plans; the admin edits them in the admin portal. New companies
-- start on Premier until billing exists, so a trial shows everything.
INSERT INTO plans (name, modules, sort_order, is_default) VALUES
  ('Basic', ARRAY['documents'], 1, false),
  ('Pro', ARRAY['documents','payments','checks','invoicing','alerts'], 2, false),
  ('Premier', ARRAY['documents','payments','checks','invoicing','alerts','email','quickbooks','bankfeed'], 3, true);

ALTER TABLE companies
  ADD COLUMN plan_id uuid REFERENCES plans(id),
  ADD COLUMN modules_off text[] NOT NULL DEFAULT '{}'
    CHECK (modules_off <@ ARRAY['documents','payments','checks','invoicing','alerts','email','quickbooks','bankfeed']);
-- Every company that exists today keeps everything it already uses.
UPDATE companies SET plan_id = (SELECT id FROM plans WHERE is_default);
ALTER TABLE companies ALTER COLUMN plan_id SET NOT NULL;

REVOKE UPDATE ON companies FROM groundup_app;
GRANT UPDATE (name, phone, address_line, city, region, postal_code, license_number, trade, modules_off) ON companies TO groundup_app;

ALTER TABLE users ADD COLUMN is_platform_admin boolean NOT NULL DEFAULT false;
REVOKE UPDATE ON users FROM groundup_app;
GRANT UPDATE (email, full_name) ON users TO groundup_app;
