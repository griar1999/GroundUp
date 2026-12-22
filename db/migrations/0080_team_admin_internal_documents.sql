-- 0080_team_admin_internal_documents.sql
-- Two owner requests of 2026-12-22.
--
-- 1. Team page: "only Admin (Me) can see the Sees column" and office managers see Pay.
--    companies.admin_user_id is the company's admin account: the person who started it (src/services/companies.js
--    signUpCompany sets it), filled here for existing companies with their earliest owner. Read by loadIdentity as
--    "companyAdmin" for the Team table (public/app.js teamScreen). member_pay becomes readable by office managers
--    (src/services/members.js withPay); changing pay still needs financials.edit.
--
-- 2. Settings → Internal documents (src/services/internaldocs.js, /api/internal-documents in src/app.js): the
--    company's own papers (W-4, insurance certificates, wire instructions, licences) kept to send to people. Only
--    those who manage settings (owner, office) see or send them. A document marked secure (wire instructions by
--    default) is never attached: each recipient gets their own link that works for 7 days
--    (internal_document_links, only its SHA-256 hash kept; GET /api/public/internal-doc/:token).

ALTER TABLE companies ADD COLUMN admin_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
UPDATE companies c SET admin_user_id = (
  SELECT m.user_id FROM memberships m WHERE m.company_id = c.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1
);

DROP POLICY member_pay_select ON member_pay;
CREATE POLICY member_pay_select ON member_pay FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND (app_can('financials.view') OR app_role() = 'office'));

CREATE TABLE internal_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  kind text NOT NULL DEFAULT 'other' CHECK (kind IN ('w4', 'w9', 'insurance', 'wire', 'license', 'other')),
  secure boolean NOT NULL DEFAULT false,
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  mime text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  storage_key text NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX internal_documents_company_idx ON internal_documents (company_id);
ALTER TABLE internal_documents ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON internal_documents TO groundup_app;
CREATE POLICY internal_documents_all ON internal_documents FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'))
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage'));

CREATE TABLE internal_document_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES internal_documents(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  sent_to text NOT NULL CHECK (length(sent_to) <= 254),
  expires_at timestamptz NOT NULL,
  opened_count integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX internal_document_links_document_idx ON internal_document_links (document_id);
ALTER TABLE internal_document_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON internal_document_links TO groundup_app;
CREATE POLICY internal_document_links_all ON internal_document_links FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'))
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage'));
