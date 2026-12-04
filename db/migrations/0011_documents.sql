-- 0011_documents.sql
-- Contracts and change orders on a job, sent to the client for an electronic
-- signature and filed back on the job once signed. Read and written by
-- src/services/documents.js through /api/projects/:id/documents and
-- /api/documents/:id (signed-in staff) and /api/public/sign/:token (the
-- client, who has no GroundUp login) in src/app.js; shown in the Documents
-- card on the job screen and on the signing page (public/app.js).
--
-- How signing works:
--   * Sending a document creates a private link. Only a scrambled copy of the
--     link's secret is stored (token_hash), like sign-in sessions and
--     invitations, so a database leak does not hand out working links.
--   * The client opens the link, reads the document, types their name, draws
--     their signature and agrees to sign electronically. What is kept is the
--     evidence of that act: name, the drawn strokes, the moment, the network
--     address and browser, and a fingerprint (SHA-256) of the exact PDF they
--     were shown. The PDF itself is never altered.
--   * A signed document cannot be changed or signed again. A document that
--     has not been signed can be cancelled (void). Nothing is ever deleted:
--     the application has no DELETE grant on this table.
--
-- Security: contracts and change orders carry prices, so they follow the
-- money rules of 0008: seeing them needs financials.view, sending or
-- cancelling needs financials.edit, and crew see none of it. The client's
-- side runs outside row-level security (they belong to no company) and is
-- limited by the service to the one document their link names.
--
-- Units: amount_cents is whole US cents and may be negative (a change order
-- that takes work out). The PDF is stored as base64 text, capped at about
-- 5 MB by the service, so it travels through any database driver unchanged
-- and is protected by the same row-level security as its record.

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('contract', 'change_order')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  -- What the client is agreeing to, in words. Optional when a PDF is attached.
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 8000),
  -- Change orders only: what it adds to (or takes off) the contract.
  amount_cents bigint CHECK (amount_cents BETWEEN -100000000000 AND 100000000000),
  recipient_name text NOT NULL DEFAULT '' CHECK (length(recipient_name) <= 120),
  file_name text NOT NULL DEFAULT '' CHECK (length(file_name) <= 200),
  file_base64 text,
  file_sha256 text,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'signed', 'void')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  signed_at timestamptz,
  signed_name text,
  -- The drawn signature as pen strokes: [[[x, y], ...], ...] on a 1000 x 300 grid.
  signature_strokes jsonb,
  signed_ip text,
  signed_user_agent text,
  voided_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  -- A signed record is complete, and only a signed record has signing details.
  CHECK ((status = 'signed') = (signed_at IS NOT NULL AND signed_name IS NOT NULL AND signature_strokes IS NOT NULL)),
  CHECK (body <> '' OR file_base64 IS NOT NULL)
);
CREATE INDEX documents_project_idx ON documents (project_id, created_at);

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON documents TO groundup_app;

CREATE POLICY documents_select ON documents FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.view'));
CREATE POLICY documents_insert ON documents FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit'));
-- Staff may only touch a document that is still waiting (new link, cancel).
-- Signing itself is done by the client's request, outside this role.
CREATE POLICY documents_update ON documents FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND status = 'sent')
  WITH CHECK (company_id = app_company_id() AND status IN ('sent', 'void'));
