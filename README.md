# GroundUp

Multi-company construction management: projects, schedules, files, invoicing status, job costing and crew plans in one place.

## Status
Phase 1 (foundation) in progress. Built and tested so far:

- Company accounts with data separated per company at the database level
- Roles: owner, office, PM, crew
- Mandatory two-factor check on every API route
- Invitations, member management, per-company board labels, audit log
- Sign-in through WorkOS (hosted sign-in page), with our own sessions: 8-hour idle sign-out, 7-day limit, sign-out
- Two-factor rule applied at sign-in: passkey, or password/emailed code plus an authenticator app; anything else is refused

- Screens: sign in / create account, create your company, accept an invitation, and Team (members, and for owners inviting people)

Live at https://app.tecturainc.com (also app.metivo.io; WorkOS staging environment until WORKOS_PRODUCTION_API_KEY and WORKOS_PRODUCTION_CLIENT_ID are both set, see src/worker.js; Neon database). Not built yet: the project board and everything after Phase 1.

## Layout
- `db/migrations/` SQL schema and row-level security policies
- `src/db/` database access (`withTenant`, migrations runner)
- `src/services/` business logic
- `src/app.js` HTTP API
- `src/auth/` sign-in routes, sessions, the two-factor rule, the WorkOS client
- `src/worker.js` Cloudflare Worker entry (production wiring)
- `public/` the screens (static files served by Cloudflare; see `assets` in wrangler.jsonc)
- `scripts/dev.mjs` local server with an in-memory database and a stand-in sign-in
- `scripts/migrate.mjs` applies migrations to a real database
- `src/permissions.js` what each role may do
- `tests/` test suite

## Run the tests
    npm ci
    npm test

## Try the screens locally
    npm run dev

Then open http://localhost:8787. Sign-in is a stand-in (pick a made-up person); the database is empty on each start.

## Configuration
Set on the Worker, never committed: `DATABASE_URL` (secret), `WORKOS_API_KEY` (secret), `WORKOS_CLIENT_ID`.
In the WorkOS dashboard: require MFA for all users, allow only email + password and passkeys as sign-in methods, and add `<site>/auth/callback` as a redirect URI.

See AGENTS.md for the project rules.
