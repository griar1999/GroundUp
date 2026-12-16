-- 0070_email_tracking.sql
-- Email tracking (owner, 2026-12-16: "add tracer on all the emails which are sent within tectura like invoice or CO
-- sent and I can see if the email was delivered, if it was open, if the invoice or co was reviewed").
--
-- email_log: one row per client email Tectura sends (an invoice, a document to sign such as a change order, a
-- payment confirmation, an invoice reminder), written by src/services/emailtrack.js when the email goes out through
-- the company mailer (src/services/companymail.js). It records which way it went (Resend or the company's own Gmail)
-- and that service's id for it, then what comes back: delivered or bounced (Resend's webhook, POST
-- /api/webhooks/resend) and opened (a 1x1 image in the email, GET /api/public/open/:id). An open is a hint only:
-- some mail apps (Apple Mail) load images on their own. Addresses and subjects are the company's own data; nothing
-- else about the reader is kept (no IP addresses or browser details).
--
-- Page views: when the client opens the invoice page or the signing page, the invoice or document counts it
-- (first, last, how many). documents.viewed_at (0054) already holds the first view of a document.
--
-- Money people read it (financials.view), as they read the invoices and documents themselves. Only the system role
-- writes it (sending, the webhook and the image run without a signed-in person).

CREATE TABLE email_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id uuid,
  kind text NOT NULL CHECK (kind IN ('invoice', 'document', 'payment_receipt', 'reminder')),
  -- The invoice (kind invoice, reminder) or document (kind document) the email is about.
  ref_id uuid,
  to_email text NOT NULL CHECK (length(to_email) <= 254),
  subject text NOT NULL DEFAULT '' CHECK (length(subject) <= 200),
  provider text NOT NULL DEFAULT '' CHECK (provider IN ('', 'resend', 'gmail')),
  provider_id text CHECK (length(provider_id) <= 200),
  sent_at timestamptz NOT NULL DEFAULT now(),
  failed boolean NOT NULL DEFAULT false,
  delivered_at timestamptz,
  bounced_at timestamptz,
  bounce_reason text CHECK (length(bounce_reason) <= 300),
  first_opened_at timestamptz,
  last_opened_at timestamptz,
  open_count integer NOT NULL DEFAULT 0,
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE
);
CREATE INDEX email_log_ref_idx ON email_log (company_id, ref_id, sent_at);
CREATE INDEX email_log_project_idx ON email_log (company_id, project_id, sent_at);
CREATE UNIQUE INDEX email_log_provider_idx ON email_log (provider, provider_id) WHERE provider_id IS NOT NULL;

ALTER TABLE email_log ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON email_log TO groundup_app;
CREATE POLICY email_log_select ON email_log FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));

ALTER TABLE invoices ADD COLUMN first_viewed_at timestamptz;
ALTER TABLE invoices ADD COLUMN last_viewed_at timestamptz;
ALTER TABLE invoices ADD COLUMN view_count integer NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN last_viewed_at timestamptz;
ALTER TABLE documents ADD COLUMN view_count integer NOT NULL DEFAULT 0;
-- Documents already opened before this count began have been viewed at least once.
UPDATE documents SET view_count = 1, last_viewed_at = viewed_at WHERE viewed_at IS NOT NULL;
