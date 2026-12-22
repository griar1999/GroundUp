-- 0076_member_pay.sql
-- A team member's pay, for the Team table (owner, 2026-12-22: "Crew/Team ... with Name, Title, Pay, Role, Sees").
-- Written and read by src/services/members.js (memberPay, setMemberPay) through GET /api/members and
-- PUT /api/members/:id/pay (src/app.js); shown on Team and a member's Info tab (public/app.js).
--
-- Rules:
--   * Pay is money: its own table so row-level security keeps it from people without money access (memberships rows
--     are readable by every member, so a column there could not be hidden). financials.view reads it;
--     financials.edit changes it.
--   * amount_cents: what they are paid per `per` (hour, day, week, month or year). Cents.

CREATE TABLE member_pay (
  membership_id uuid PRIMARY KEY REFERENCES memberships(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 100000000000),
  per text NOT NULL DEFAULT 'hour' CHECK (per IN ('hour', 'day', 'week', 'month', 'year')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE member_pay ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON member_pay TO groundup_app;
CREATE POLICY member_pay_select ON member_pay FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY member_pay_write ON member_pay FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit'))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
