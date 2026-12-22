-- 0079_member_profile.sql
-- A team member's full profile (owner, 2026-12-22: "Members needs to have a full profile, Name, DOB, Phone, email,
-- address, HR (pay) if Day, then need to have Hours field (Hours in a day)").
-- Written and read by src/services/members.js (withProfile, setMemberProfile, setMemberPay) through GET /api/members,
-- PUT /api/members/:id/profile and PUT /api/members/:id/pay (src/app.js); shown on a member's Info tab (public/app.js).
-- Name, phone (memberships.mobile) and e-mail (users.email, the sign-in address) already exist.
--
-- Rules:
--   * Date of birth and home address are private HR details: their own table, read and changed only by people who
--     manage the team (members.manage, owners), because memberships rows are readable by every member.
--   * hours_per_day: for pay per day, how many hours make the day (so a day rate can be read as an hourly cost).
--     Only meaningful when per = 'day'; between 0.5 and 24.

CREATE TABLE member_profiles (
  membership_id uuid PRIMARY KEY REFERENCES memberships(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  birth_date date,
  address_line text NOT NULL DEFAULT '' CHECK (length(address_line) <= 200),
  city text NOT NULL DEFAULT '' CHECK (length(city) <= 100),
  region text NOT NULL DEFAULT '' CHECK (length(region) <= 50),
  postal_code text NOT NULL DEFAULT '' CHECK (length(postal_code) <= 20),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE member_profiles ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON member_profiles TO groundup_app;
CREATE POLICY member_profiles_all ON member_profiles FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('members.manage'))
  WITH CHECK (company_id = app_company_id() AND app_can('members.manage'));

ALTER TABLE member_pay ADD COLUMN hours_per_day numeric(4,2) CHECK (hours_per_day IS NULL OR hours_per_day BETWEEN 0.5 AND 24);
