-- 0024_clients.sql
-- Clients as records of their own, so one client's details are typed once
-- and its jobs, invoices, payments and documents can be seen together.
-- Read and written by src/services/clients.js through /api/clients in
-- src/app.js; shown on the Clients tab and the client profile (public/app.js).
-- src/services/projects.js links a job to its client by name when the job is
-- saved, and src/services/invoices.js emails invoices to the billing email.
--
-- Until now a client was free text on each job. Jobs keep those columns (the
-- site contact for that job); projects.client_id says which client the job
-- belongs to. Existing jobs are grouped below: the same client name, ignoring
-- capitals and outer spaces, becomes one client.
--
-- Who may see and change clients: the people who run jobs (projects.edit:
-- owner, office, project managers). Crew and outside collaborators have no
-- access; they still see the site contact on their own jobs. The money shown
-- on a client's profile comes from the job tables, whose own policies still
-- require financials.view. tax_id sits on this table, so the service only
-- returns or changes it for people with financials access.

CREATE TABLE clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  phone text NOT NULL DEFAULT '' CHECK (length(phone) <= 40),
  email text NOT NULL DEFAULT '' CHECK (length(email) <= 200),
  address_line text NOT NULL DEFAULT '' CHECK (length(address_line) <= 200),
  city text NOT NULL DEFAULT '' CHECK (length(city) <= 80),
  region text NOT NULL DEFAULT '' CHECK (length(region) <= 40),
  postal_code text NOT NULL DEFAULT '' CHECK (length(postal_code) <= 20),
  -- Where invoices go when it differs from the main email.
  billing_email text NOT NULL DEFAULT '' CHECK (length(billing_email) <= 200),
  payment_terms text NOT NULL DEFAULT '' CHECK (length(payment_terms) <= 80),
  tax_id text NOT NULL DEFAULT '' CHECK (length(tax_id) <= 40),
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX clients_name_key ON clients (company_id, lower(btrim(name)));

CREATE TABLE client_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  client_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  title text NOT NULL DEFAULT '' CHECK (length(title) <= 80),
  phone text NOT NULL DEFAULT '' CHECK (length(phone) <= 40),
  email text NOT NULL DEFAULT '' CHECK (length(email) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, client_id) REFERENCES clients (company_id, id) ON DELETE CASCADE
);
CREATE INDEX client_contacts_client_idx ON client_contacts (client_id);

ALTER TABLE projects
  ADD COLUMN client_id uuid,
  ADD FOREIGN KEY (company_id, client_id) REFERENCES clients (company_id, id) ON DELETE SET NULL (client_id);
CREATE INDEX projects_client_idx ON projects (client_id);

ALTER TABLE clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_contacts ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON clients, client_contacts TO groundup_app;

CREATE POLICY clients_select ON clients FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY clients_insert ON clients FOR INSERT TO groundup_app WITH CHECK (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY clients_update ON clients FOR UPDATE TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit')) WITH CHECK (company_id = app_company_id());
CREATE POLICY clients_delete ON clients FOR DELETE TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY client_contacts_select ON client_contacts FOR SELECT TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY client_contacts_insert ON client_contacts FOR INSERT TO groundup_app WITH CHECK (company_id = app_company_id() AND app_can('projects.edit'));
CREATE POLICY client_contacts_update ON client_contacts FOR UPDATE TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit')) WITH CHECK (company_id = app_company_id());
CREATE POLICY client_contacts_delete ON client_contacts FOR DELETE TO groundup_app USING (company_id = app_company_id() AND app_can('projects.edit'));

-- Existing jobs: one client per distinct name, with the phone and email of
-- its most recently created job that has them.
INSERT INTO clients (company_id, name, phone, email)
SELECT DISTINCT ON (p.company_id, lower(btrim(p.client_name)))
       p.company_id, btrim(p.client_name),
       COALESCE((SELECT q.client_phone FROM projects q WHERE q.company_id = p.company_id AND lower(btrim(q.client_name)) = lower(btrim(p.client_name)) AND q.client_phone <> '' ORDER BY q.created_at DESC LIMIT 1), ''),
       COALESCE((SELECT q.client_email FROM projects q WHERE q.company_id = p.company_id AND lower(btrim(q.client_name)) = lower(btrim(p.client_name)) AND q.client_email <> '' ORDER BY q.created_at DESC LIMIT 1), '')
  FROM projects p
 WHERE btrim(p.client_name) <> ''
 ORDER BY p.company_id, lower(btrim(p.client_name)), p.created_at;

UPDATE projects p SET client_id = c.id
  FROM clients c
 WHERE c.company_id = p.company_id AND lower(btrim(c.name)) = lower(btrim(p.client_name)) AND btrim(p.client_name) <> '';

-- Each client's project managers, as named on its jobs, become its contacts.
INSERT INTO client_contacts (company_id, client_id, name, title, phone, email)
SELECT DISTINCT ON (p.client_id, lower(btrim(p.client_pm)))
       p.company_id, p.client_id, btrim(p.client_pm), 'Project manager', p.client_pm_phone, p.client_pm_email
  FROM projects p
 WHERE p.client_id IS NOT NULL AND btrim(p.client_pm) <> ''
 ORDER BY p.client_id, lower(btrim(p.client_pm)), p.created_at DESC;
