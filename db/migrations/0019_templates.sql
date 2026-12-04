-- 0019_templates.sql
-- Templates: a company's own wording for the documents it sends for
-- signature and for the emails GroundUp sends on its behalf. Read and written
-- by src/services/templates.js through /api/templates in src/app.js; edited
-- under Settings > Templates and picked in a job's Documents card
-- (public/app.js). Part of the "documents" module.
--
--   * kind 'document': name, the type of document it makes (doc_kind) and the
--     text. Fields such as {{Client}} are filled in from the job when the
--     template is used; the filled text becomes documents.body, so the limit
--     here matches that column (8,000 characters).
--   * kind 'message': the email for one fixed occasion (slot). A company has
--     at most one per slot and cannot delete it, only reword it. The signing
--     link and the privacy line are always added by the server
--     (src/services/email.js), so a template cannot leave them out.
--
-- Every company gets starter templates (also listed in
-- src/services/defaults.js for companies that sign up later) and edits its
-- own copy. The starter contract is a plain starting point, not legal advice.
--
-- Who may do what: wording is a settings matter (settings.manage) and is read
-- by the people who send documents (financials.view). Crew see none of it.
--
-- Also here: documents may now be of kind 'other' (a custom template such as
-- a lien release). Signing one records the signature and changes no money.

CREATE TABLE templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('document', 'message')),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  doc_kind text CHECK (doc_kind IN ('contract', 'change_order', 'other')),
  slot text CHECK (slot IN ('signature_request')),
  subject text NOT NULL DEFAULT '' CHECK (length(subject) <= 150),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),
  is_starter boolean NOT NULL DEFAULT false,
  -- Order added, so lists stay in the order the company built them.
  seq bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A document template says what it makes; a message belongs to an occasion.
  CHECK ((kind = 'document') = (doc_kind IS NOT NULL)),
  CHECK ((kind = 'message') = (slot IS NOT NULL)),
  UNIQUE (company_id, slot)
);
CREATE INDEX templates_company_idx ON templates (company_id, kind, created_at);

ALTER TABLE templates ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON templates TO groundup_app;

CREATE POLICY templates_select ON templates FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND (app_can('settings.manage') OR app_can('financials.view')));
CREATE POLICY templates_insert ON templates FOR INSERT TO groundup_app
  WITH CHECK (company_id = app_company_id() AND app_can('settings.manage'));
CREATE POLICY templates_update ON templates FOR UPDATE TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage'))
  WITH CHECK (company_id = app_company_id());
CREATE POLICY templates_delete ON templates FOR DELETE TO groundup_app
  USING (company_id = app_company_id() AND app_can('settings.manage') AND kind = 'document');

-- Starters for the companies that already exist. Keep the wording in step
-- with STARTER_TEMPLATES in src/services/defaults.js.
INSERT INTO templates (company_id, kind, name, doc_kind, slot, subject, body, is_starter)
SELECT c.id, t.kind, t.name, t.doc_kind, t.slot, t.subject, t.body, true
  FROM companies c
 CROSS JOIN (VALUES
   (1, 'document', 'Contract', 'contract', NULL, '', 'Construction Agreement

{{Company}} (Contractor) and {{Client}} (Client) agree as follows.

Project: {{Job name}}, {{Job address}}

Scope of work: {{Description}}

Contract price: {{Contract total}}, paid according to the payment schedule provided by Contractor.

Changes to the work or the price must be agreed in a signed change order.

Dated {{Today}}'),
   (2, 'document', 'Change order', 'change_order', NULL, '', 'Change Order

{{Company}} and {{Client}} agree to the following change to the work at {{Job address}}:

{{Description}}

This change adds {{Amount}} to the contract, for a new total of {{New contract total}}.

Dated {{Today}}'),
   (3, 'message', 'Signature request', NULL, 'signature_request', '{{Company}} sent you “{{Document}}” to sign', 'Hello {{Client}},

{{Company}} sent you “{{Document}}” to review and sign.')
 ) AS t (ord, kind, name, doc_kind, slot, subject, body)
 ORDER BY c.created_at, t.ord;

ALTER TABLE documents DROP CONSTRAINT documents_kind_check;
ALTER TABLE documents ADD CONSTRAINT documents_kind_check CHECK (kind IN ('contract', 'change_order', 'other'));
