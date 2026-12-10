-- 0059_rfis.sql
-- RFIs (requests for information) on a job (owner, 2026-12-10: "subs requesting information on a particular section
-- of the plan; either the GC provides clarity or sends the request off to engineers"). Each RFI is numbered within
-- its job (RFI-001, ...), names the plan sheet or detail it is about, says who it is waiting on, and ends with an
-- answer. A sub asks on a private link per job (rfi_links); an engineer or architect answers on a private link per
-- RFI (the engineer_* columns), without a Tectura login. An answer with a cost impact can become a change order on
-- the sub's subcontract (subcontract_changes, 0055).
-- Read and written by src/services/rfis.js through /api/projects/:id/rfis, /api/rfis/*, /api/public/rfi/* and
-- /api/public/rfi-ask/* (src/app.js); shown on a job's RFIs tab, the sub's RFI page and the engineer's answer page
-- (public/app.js).
--
-- Security: RFIs are about the work, not money, so they follow projects.edit (owner, office and PMs); crew and
-- outside collaborators see none. Only a scrambled copy of each link's secret is stored (as 0011, 0055). A link
-- reaches one job's RFIs from one sub (rfi_links), or one RFI (the engineer's), and nothing else of the job.

CREATE TABLE rfis (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  number integer NOT NULL CHECK (number BETWEEN 1 AND 9999),
  subject text NOT NULL CHECK (length(btrim(subject)) BETWEEN 1 AND 160),
  question text NOT NULL CHECK (length(btrim(question)) BETWEEN 1 AND 4000),
  -- The plan sheet or detail it is about, as the plans name it ("A3.1, detail 4").
  sheet text NOT NULL DEFAULT '' CHECK (length(sheet) <= 80),
  -- Who asked: a sub (sub_id, and their name kept in from_name), or a name typed by the company.
  sub_id uuid,
  from_name text NOT NULL DEFAULT '' CHECK (length(from_name) <= 120),
  -- 'open': waiting for an answer; 'answered': an answer is in, for the company to accept; 'closed': settled.
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'closed')),
  -- Who has it now: the company ('us'), the engineer or architect, or the sub (asked for more detail).
  waiting_on text NOT NULL DEFAULT 'us' CHECK (waiting_on IN ('us', 'engineer', 'sub')),
  due_on date,
  answer text NOT NULL DEFAULT '' CHECK (length(answer) <= 4000),
  answered_by text NOT NULL DEFAULT '' CHECK (length(answered_by) <= 120),
  answered_at timestamptz,
  cost_impact boolean NOT NULL DEFAULT false,
  schedule_impact boolean NOT NULL DEFAULT false,
  -- The job's files sent with it (plan sheets, photos), as bid packages do.
  file_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(file_ids) <= 20),
  -- The engineer or architect it was sent to, and their private answer link.
  engineer_name text NOT NULL DEFAULT '' CHECK (length(engineer_name) <= 120),
  engineer_email text NOT NULL DEFAULT '' CHECK (length(engineer_email) <= 254),
  engineer_token_hash text UNIQUE,
  engineer_expires_at timestamptz,
  engineer_sent_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (project_id, number),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, sub_id) REFERENCES subs (company_id, id)
);
CREATE INDEX rfis_project_idx ON rfis (project_id);

-- A sub's private link to ask RFIs on one job and read the answers to theirs.
CREATE TABLE rfi_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  sub_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, sub_id),
  FOREIGN KEY (company_id, project_id) REFERENCES projects (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, sub_id) REFERENCES subs (company_id, id)
);

ALTER TABLE rfis ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfi_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON rfis, rfi_links TO groundup_app;
-- The job must be one this person can see, as for every job record.
CREATE POLICY rfis_all ON rfis FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = rfis.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = rfis.project_id));
-- Sub links name a sub, and the sub list is money people's (0055), so making one needs financials.edit too.
CREATE POLICY rfi_links_select ON rfi_links FOR SELECT TO groundup_app
  USING (company_id = app_company_id() AND app_can('projects.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = rfi_links.project_id));
CREATE POLICY rfi_links_write ON rfi_links FOR ALL TO groundup_app
  USING (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = rfi_links.project_id))
  WITH CHECK (company_id = app_company_id() AND app_can('financials.edit') AND EXISTS (SELECT 1 FROM projects p WHERE p.id = rfi_links.project_id));
