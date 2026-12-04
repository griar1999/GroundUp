-- 0015_client_contact.sql
-- Contact details on a job: the client's own phone and email, and an email
-- for the client's project manager (their phone came in 0012). Read and
-- written by src/services/projects.js; shown on the job form and job card in
-- public/app.js.
--
-- Who sees them: these live on the job, so everyone who can see the job can
-- see them, crew included (they call the site contact from My work). No
-- money is involved.

ALTER TABLE projects ADD COLUMN client_phone text NOT NULL DEFAULT '' CHECK (length(client_phone) <= 40);
ALTER TABLE projects ADD COLUMN client_email text NOT NULL DEFAULT '' CHECK (length(client_email) <= 200);
ALTER TABLE projects ADD COLUMN client_pm_email text NOT NULL DEFAULT '' CHECK (length(client_pm_email) <= 200);
