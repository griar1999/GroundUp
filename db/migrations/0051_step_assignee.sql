-- 0051_step_assignee.sql
-- Who a step is for. The job's To Do list (public/app.js, schedule) lets a step be given
-- to one person, typed as "@Adi" in the add-a-step box or picked on the step; the step
-- then shows "Adi · Due Fri". Read and written through /api/projects/:id/tasks and
-- /api/tasks/:id (src/services/projects.js addTask / updateTask).
--
-- Only a member of the same company can be named: the foreign key is to memberships, and
-- removing the person from the company leaves the step unassigned rather than deleting it.
-- Security: unchanged. The step's existing row-level security decides who sees and changes it,
-- and changing it still needs projects.edit (checked in src/app.js).

ALTER TABLE project_tasks ADD COLUMN assigned_to uuid;
ALTER TABLE project_tasks ADD CONSTRAINT project_tasks_assignee_fk
  FOREIGN KEY (company_id, assigned_to) REFERENCES memberships (company_id, user_id) ON DELETE SET NULL (assigned_to);
CREATE INDEX project_tasks_assignee_idx ON project_tasks (assigned_to) WHERE assigned_to IS NOT NULL;
