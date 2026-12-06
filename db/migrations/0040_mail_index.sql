-- 0040_mail_index.sql
-- The Mail section's index: one row per Gmail conversation of a person's own
-- connected mailbox, holding only what the list needs (subject, who, a
-- preview line, date, flags, labels). Message text and attachments are never
-- stored: they are fetched from Gmail when a conversation is opened.
-- Written by src/services/mailbox.js (sync with Gmail), read through
-- /api/mail in src/app.js, shown by the Mail screens in public/app.js.
--
-- Privacy rule: a mailbox is personal. Row-level security lets a person see
-- and change only their own rows (user_id = app_user_id()), in their own
-- company, and only while they hold projects.edit (the people who may
-- connect Gmail). Nobody, the owner included, can read a colleague's index.
-- Disconnecting Gmail deletes that person's rows (src/services/connections.js).

CREATE TABLE mail_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Gmail's own id of the conversation.
  gmail_thread_id text NOT NULL CHECK (gmail_thread_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  subject text NOT NULL DEFAULT '',
  -- Gmail's preview of the newest message (a line of text, not the message).
  snippet text NOT NULL DEFAULT '',
  -- Who is in the conversation, as the list shows it ("me, Dana Sample").
  senders text NOT NULL DEFAULT '',
  -- Every address in From/To/Cc, lower case: ties mail to coordinators and clients.
  addresses text[] NOT NULL DEFAULT '{}',
  last_at timestamptz NOT NULL,
  message_count int NOT NULL DEFAULT 1,
  unread boolean NOT NULL DEFAULT false,
  starred boolean NOT NULL DEFAULT false,
  has_attachment boolean NOT NULL DEFAULT false,
  -- Gmail's labels across the conversation's messages (INBOX, SENT, DRAFT, TRASH, ...).
  labels text[] NOT NULL DEFAULT '{}',
  -- The job the conversation is filed under: found from the subject, or set
  -- by the person (filed = true, which the sync then leaves alone).
  project_id uuid,
  filed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, user_id, gmail_thread_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE SET NULL (project_id)
);
CREATE INDEX mail_threads_list_idx ON mail_threads (company_id, user_id, last_at DESC);
CREATE INDEX mail_threads_project_idx ON mail_threads (project_id);

-- Where each mailbox's sync stands: Gmail's history marker for changes since
-- the last sync, and the page cursors of the first read of older mail.
CREATE TABLE mail_sync (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  history_id text,
  backfill_token text,
  backfill_done boolean NOT NULL DEFAULT false,
  attachment_token text,
  attachment_done boolean NOT NULL DEFAULT false,
  synced_at timestamptz,
  PRIMARY KEY (company_id, user_id)
);

ALTER TABLE mail_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_sync ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON mail_threads, mail_sync TO groundup_app;

CREATE POLICY mail_threads_own ON mail_threads FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND user_id = app_user_id() AND app_can('projects.edit'))
  WITH CHECK (company_id = app_company_id() AND user_id = app_user_id() AND app_can('projects.edit'));
CREATE POLICY mail_sync_own ON mail_sync FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND user_id = app_user_id() AND app_can('projects.edit'))
  WITH CHECK (company_id = app_company_id() AND user_id = app_user_id() AND app_can('projects.edit'));
