-- 0063_job_tabs.sql
-- The tabs a job leaves out (owner, 2026-12-10: "not every job needs all the tabs"). A small job may not need
-- Plans, RFIs, Submittals, Bid or E-mail; whoever may edit the job ticks them off on the job page, and the job then
-- shows only the rest to everyone. Job is always shown. Written by PATCH /api/projects/:id (hiddenTabs, checked
-- against the list in src/services/projects.js), read with the job. Empty = every tab, as before.

ALTER TABLE projects ADD COLUMN hidden_tabs text[] NOT NULL DEFAULT '{}' CHECK (cardinality(hidden_tabs) <= 12);
