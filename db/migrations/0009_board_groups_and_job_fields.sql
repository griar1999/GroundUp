-- 0009_board_groups_and_job_fields.sql
-- Shapes the job board like the boards contractors already keep: jobs sit in
-- board groups (for example "Awarded / In Progress"), and the phase is a
-- separate label on each job. Also adds the everyday job fields: job type,
-- city, the client's project manager, signature status and walk-through date.
-- Read and written by src/services/projects.js; group, type and the existing
-- label kinds are managed in Settings (src/services/settings.js).
--
-- Nothing here is specific to one company: groups and job types are two more
-- kinds of per-company label, and every company edits its own lists.
--
-- Not money: none of these fields is financial, so they stay on projects,
-- which everyone in the company can read. Payment status stays in
-- project_money (0008).

ALTER TABLE status_options DROP CONSTRAINT status_options_kind_check;
ALTER TABLE status_options ADD CONSTRAINT status_options_kind_check
  CHECK (kind IN ('phase', 'payment', 'signature', 'delivery', 'group', 'type'));

ALTER TABLE projects
  ADD COLUMN group_id uuid,
  ADD COLUMN type_id uuid,
  ADD COLUMN signature_status_id uuid,
  ADD COLUMN city text NOT NULL DEFAULT '' CHECK (length(city) <= 80),
  -- The project manager on the client's side, as the company writes the name.
  -- Free text, not a member: that person does not have a GroundUp login.
  ADD COLUMN client_pm text NOT NULL DEFAULT '' CHECK (length(client_pm) <= 120),
  -- A calendar day, like start_date and end_date (see 0007).
  ADD COLUMN walkthrough_date date,
  -- Same pattern as phase_id in 0007: company_id is part of the key so a job
  -- can never point at another company's label, and deleting a label leaves
  -- the job in place.
  ADD FOREIGN KEY (company_id, group_id) REFERENCES status_options (company_id, id) ON DELETE SET NULL (group_id),
  ADD FOREIGN KEY (company_id, type_id) REFERENCES status_options (company_id, id) ON DELETE SET NULL (type_id),
  ADD FOREIGN KEY (company_id, signature_status_id) REFERENCES status_options (company_id, id) ON DELETE SET NULL (signature_status_id);

-- Companies created before this migration get the same starter groups and job
-- types a new company gets (src/services/defaults.js), so their board is not
-- one long "No group" list. They rename or remove them in Settings.
INSERT INTO status_options (company_id, kind, label, color, sort_order, is_closed)
SELECT c.id, d.kind, d.label, d.color, d.sort_order, d.is_closed
  FROM companies c
 CROSS JOIN (VALUES
   ('group', 'Awarded / In Progress', '#ff642e', 0, false),
   ('group', 'Almost Done', '#fdab3d', 1, false),
   ('group', 'Completed', '#00c875', 2, true),
   ('type', 'New Build', '#00c875', 0, false),
   ('type', 'Remodel', '#fdab3d', 1, false)
 ) AS d(kind, label, color, sort_order, is_closed)
 WHERE NOT EXISTS (SELECT 1 FROM status_options s WHERE s.company_id = c.id AND s.kind = d.kind);
