-- 0064_plaid.sql
-- The bank feed (owner, 2026-12-12: connect the bank instead of uploading statements). A company connects a bank or
-- card through Plaid, read-only; each connection (a Plaid "item") keeps its access token sealed with CONNECTIONS_KEY
-- (never readable in the database, never sent to the browser) and the point the daily sync reached. Each account at
-- the bank is tied to one Reconcile account, and its transactions arrive as Reconcile lines in a "Bank feed" month,
-- where they are matched like uploaded ones. Written by src/services/plaid.js (connect, sync, disconnect), read by
-- Settings > Connections > Plaid. Owners only (connections.manage), and the database checks it too.

CREATE TABLE plaid_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  item_id text NOT NULL CHECK (length(item_id) <= 100),
  institution text NOT NULL DEFAULT '' CHECK (length(institution) <= 120),
  token_cipher text NOT NULL CHECK (length(token_cipher) <= 2000),
  -- Plaid's /transactions/sync cursor: where the last sync stopped. Empty before the first sync.
  sync_cursor text NOT NULL DEFAULT '' CHECK (length(sync_cursor) <= 2000),
  last_synced_at timestamptz,
  -- The last problem Plaid reported (for example the bank needing a new sign-in), cleared by a good sync.
  last_error text NOT NULL DEFAULT '' CHECK (length(last_error) <= 300),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, item_id)
);

CREATE TABLE plaid_accounts (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  item_id uuid NOT NULL,
  account_id text NOT NULL CHECK (length(account_id) <= 100),
  name text NOT NULL DEFAULT '' CHECK (length(name) <= 120),
  mask text NOT NULL DEFAULT '' CHECK (length(mask) <= 8),
  kind text NOT NULL CHECK (kind IN ('bank', 'card')),
  recon_account_id uuid,
  PRIMARY KEY (company_id, account_id),
  FOREIGN KEY (company_id, item_id) REFERENCES plaid_items (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, recon_account_id) REFERENCES recon_accounts (company_id, id) ON DELETE SET NULL (recon_account_id)
);

-- A line that came from the feed carries Plaid's transaction id, so a transaction is never added twice and Plaid's
-- later changes or removals find it.
ALTER TABLE recon_lines ADD COLUMN plaid_txn_id text CHECK (length(plaid_txn_id) <= 100);
CREATE UNIQUE INDEX recon_lines_plaid_key ON recon_lines (company_id, plaid_txn_id) WHERE plaid_txn_id IS NOT NULL;

ALTER TABLE plaid_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE plaid_accounts ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON plaid_items, plaid_accounts TO groundup_app;
CREATE POLICY plaid_items_all ON plaid_items FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('connections.manage'))
  WITH CHECK (company_id = app_company_id() AND app_can('connections.manage'));
CREATE POLICY plaid_accounts_all ON plaid_accounts FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('connections.manage'))
  WITH CHECK (company_id = app_company_id() AND app_can('connections.manage'));
