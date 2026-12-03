# GroundUp

Multi-company construction management: projects, schedules, files, invoicing status, job costing and crew plans in one place.

## Status
Phase 1 (foundation) in progress. Built and tested so far:

- Company accounts with data separated per company at the database level
- Roles: owner, office, PM, crew
- Mandatory two-factor check on every API route
- Invitations, member management, per-company board labels, audit log

Not built yet: the login provider connection, the screens, hosting configuration.

## Layout
- `db/migrations/` SQL schema and row-level security policies
- `src/db/` database access (`withTenant`, migrations runner)
- `src/services/` business logic
- `src/app.js` HTTP API
- `src/permissions.js` what each role may do
- `tests/` test suite

## Run the tests
    npm ci
    npm test

See AGENTS.md for the project rules.
