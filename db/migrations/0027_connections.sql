-- 0027_connections.sql
-- Connections to outside services (Dropbox, Box, Google Drive, Gmail,
-- QuickBooks, Plaid), kept in one place under Settings. Read and written by
-- src/services/connections.js through /api/connections in src/app.js; shown on
-- Settings > Connections (public/app.js).
--
-- Rules, enforced here as well as in the service:
--   * A connection belongs to one company. Gmail is the exception to "one per
--     company": each person connects their own mailbox, so its rows carry the
--     person (user_id) and only that person sees them.
--   * Company connections are for the people who manage settings (owner, office).
--   * The keys a service hands back (token_cipher) are stored encrypted and are
--     never readable by the app role: column grants leave that column out, so no
--     screen or API route running as a signed-in person can select it. Only the
--     server's own system path (connecting, disconnecting, and later the syncs)
--     touches it.
--   * A row may exist before anything is connected: it then only holds the
--     choices made on the screen (settings). connected_at says whether it is live.

CREATE TABLE connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('dropbox', 'box', 'gdrive', 'gmail', 'quickbooks', 'plaid')),
  -- Set only for a personal connection (Gmail): whose mailbox it is.
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  CHECK ((provider = 'gmail') = (user_id IS NOT NULL)),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The account on the other side, as that service names it (shown on screen).
  account_label text CHECK (length(account_label) <= 200),
  token_cipher text,
  connected_by uuid REFERENCES users(id) ON DELETE SET NULL,
  connected_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((connected_at IS NULL) = (token_cipher IS NULL))
);
CREATE UNIQUE INDEX connections_company_key ON connections (company_id, provider) WHERE user_id IS NULL;
CREATE UNIQUE INDEX connections_person_key ON connections (company_id, provider, user_id) WHERE user_id IS NOT NULL;

ALTER TABLE connections ENABLE ROW LEVEL SECURITY;
GRANT SELECT (id, company_id, provider, user_id, settings, account_label, connected_by, connected_at, updated_at) ON connections TO groundup_app;
GRANT INSERT (company_id, provider, user_id, settings) ON connections TO groundup_app;
GRANT UPDATE (settings, updated_at) ON connections TO groundup_app;

CREATE POLICY connections_all ON connections FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND CASE WHEN user_id IS NULL THEN app_can('settings.manage') ELSE user_id = app_user_id() AND app_can('projects.edit') END)
  WITH CHECK (company_id = app_company_id() AND CASE WHEN user_id IS NULL THEN app_can('settings.manage') ELSE user_id = app_user_id() AND app_can('projects.edit') END);

-- One row per sign-in round trip to an outside service. The random value sent
-- along (state) comes back with the answer; only its hash is kept, it works
-- once, and it expires after ten minutes. No grants: system path only.
CREATE TABLE connection_states (
  state_hash text PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE connection_states ENABLE ROW LEVEL SECURITY;
