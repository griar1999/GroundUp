-- 0004_app_role_switch.sql
-- Lets the table-owning login role switch into the restricted role
-- groundup_app, which is how every company request is locked to one company
-- (SET LOCAL ROLE in src/db/tenant.js).
--
-- Why this is needed: from Postgres 16 on, the role that creates another role
-- may administer it but may not switch into it until that is granted
-- explicitly. On a managed database such as Neon the login role is not a
-- superuser, so without this grant every company request fails with
-- "permission denied to set role". Found on the first run against Neon
-- (Postgres 18); the in-process test database did not show it because it runs
-- as a superuser.
--
-- INHERIT FALSE: the login role gains nothing by merely being a member; it
-- only gets the restricted role's limits when it deliberately switches.

DO $$
BEGIN
  EXECUTE format('GRANT groundup_app TO %I WITH SET TRUE, INHERIT FALSE', current_user);
END
$$;
