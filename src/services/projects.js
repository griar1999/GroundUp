// src/services/projects.js
// Jobs and their checklist items: the job board. Serves /api/projects and
// /api/tasks in src/app.js, shown by the Jobs screens in public/app.js.
// Reads/writes: projects, project_tasks, status_options (labels and starter
// schedule steps, read only), audit_log. Schema: 0007, 0009, 0010.
//
// Business rules:
//   * Everyone in the company can see jobs (crew need them on site). Changing
//     a job needs projects.edit; the API checks it and row-level security
//     checks it again.
//   * No money here. Contract amounts and payment status are owner-only and
//     are kept out of these tables entirely.
//   * A job's checklist is its schedule: each item can carry a date. A new
//     job starts with the company's starter steps (Settings), undated.
//   * Jobs are archived, never deleted, so history keeps its job.
//   * Dates are calendar days ("2026-03-03") with no time or time zone. They
//     go in and out as text so a job never shifts a day for someone in
//     another time zone.

import { HttpError, isUniqueViolation } from '../errors.js';
import { recordAudit } from './audit.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// [API field, column, longest text allowed]. Lengths match the CHECK
// constraints in 0007_projects.sql.
const TEXT_FIELDS = [
  ['jobNumber', 'job_number', 30],
  ['name', 'name', 120],
  ['clientName', 'client_name', 120],
  ['address', 'address', 200],
  ['city', 'city', 80],
  ['clientPm', 'client_pm', 120],
  ['notes', 'notes', 4000],
];

// Fields that point at one of the company's own labels: [API field, column,
// label kind, what to call it in an error].
const LABEL_FIELDS = [
  ['groupId', 'group_id', 'group', 'group'],
  ['phaseId', 'phase_id', 'phase', 'phase'],
  ['typeId', 'type_id', 'type', 'job type'],
  ['signatureStatusId', 'signature_status_id', 'signature', 'signature status'],
];

const PROJECT_COLUMNS = `
  p.id, p.job_number AS "jobNumber", p.name, p.client_name AS "clientName", p.address,
  p.city, p.client_pm AS "clientPm", p.group_id AS "groupId", p.phase_id AS "phaseId", p.type_id AS "typeId",
  p.signature_status_id AS "signatureStatusId", to_char(p.start_date, 'YYYY-MM-DD') AS "startDate",
  to_char(p.end_date, 'YYYY-MM-DD') AS "endDate", to_char(p.walkthrough_date, 'YYYY-MM-DD') AS "walkthroughDate",
  p.notes, p.archived_at IS NOT NULL AS archived`;

const TASK_COLUMNS = `id, title, is_done AS "isDone", to_char(due_date, 'YYYY-MM-DD') AS "dueDate", sort_order AS "sortOrder"`;

function invalid(message) {
  return new HttpError(400, 'invalid_project', message);
}

/** A real calendar day as YYYY-MM-DD, null to clear it, or undefined if absent. */
function cleanDay(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  // Round-trip through Date so "2026-02-31" is refused rather than rolled over.
  if (typeof value !== 'string' || !DAY.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw invalid(`${label} must be a valid date.`);
  }
  return value;
}

/**
 * Validates the fields a request may set on a job. Only fields that are
 * present are returned, so the same function serves create and partial update.
 * @returns {Record<string, any>} column name -> clean value
 */
async function cleanProject(tx, input) {
  const out = {};
  for (const [key, column, max] of TEXT_FIELDS) {
    const raw = input[key];
    if (raw === undefined) continue;
    if (raw !== null && typeof raw !== 'string') throw invalid('Job details must be text.');
    const value = (raw ?? '').trim();
    if (value.length > max) throw invalid('One of the job details is too long. Shorten it and try again.');
    if (key === 'name' && value.length < 1) throw invalid('Enter a job name.');
    out[column] = value;
  }
  const start = cleanDay(input.startDate, 'Start date');
  const end = cleanDay(input.endDate, 'End date');
  if (start !== undefined) out.start_date = start;
  if (end !== undefined) out.end_date = end;

  const walkthrough = cleanDay(input.walkthroughDate, 'Walk-through date');
  if (walkthrough !== undefined) out.walkthrough_date = walkthrough;

  for (const [key, column, kind, word] of LABEL_FIELDS) {
    const value = input[key];
    if (value === undefined) continue;
    if (value === null || value === '') {
      out[column] = null;
      continue;
    }
    // Looked up inside the company's transaction, so another company's label
    // id is simply "not found" here, and a label of the wrong kind is refused.
    const found = UUID.test(String(value))
      ? (await tx.query('SELECT 1 FROM status_options WHERE id = $1 AND kind = $2', [value, kind])).rows.length
      : 0;
    if (!found) throw invalid(`Choose a ${word} from the list.`);
    out[column] = value;
  }
  if (input.archived !== undefined) {
    if (typeof input.archived !== 'boolean') throw invalid('Archived must be true or false.');
    out.archived = input.archived;
  }
  return out;
}

/** Turns database errors a person can fix into plain messages. */
function explain(err) {
  if (isUniqueViolation(err)) return new HttpError(409, 'job_number_exists', 'Another job already uses that job number.');
  // 23514 = CHECK violation; the only one a clean request can hit is the date order.
  if (err?.code === '23514') return invalid('The end date cannot be before the start date.');
  return err;
}

/**
 * Jobs for the board, with how many checklist items each has and how many are
 * done. Archived jobs are left out unless asked for.
 */
export async function listProjects(tx, { archived = false } = {}) {
  const { rows } = await tx.query(
    `SELECT ${PROJECT_COLUMNS},
            (SELECT count(*)::int FROM project_tasks t WHERE t.project_id = p.id) AS "taskCount",
            (SELECT count(*)::int FROM project_tasks t WHERE t.project_id = p.id AND t.is_done) AS "doneCount",
            n.title AS "nextTitle", to_char(n.due_date, 'YYYY-MM-DD') AS "nextDue"
       FROM projects p
       -- The earliest dated step not yet done: the card's "Next" line, or its
       -- "Late" line when that day has passed (the screen compares with today).
       LEFT JOIN LATERAL (
         SELECT t.title, t.due_date FROM project_tasks t
          WHERE t.project_id = p.id AND NOT t.is_done AND t.due_date IS NOT NULL
          ORDER BY t.due_date, t.sort_order LIMIT 1) n ON true
      WHERE (p.archived_at IS NOT NULL) = $1
      ORDER BY p.start_date NULLS LAST, lower(p.name)`,
    [Boolean(archived)],
  );
  return rows;
}

/**
 * Every dated step that is still open, on jobs that are on the board, in date
 * order: the Schedule tab. No money, so everyone who can see jobs can see it.
 */
export async function listSchedule(tx) {
  const { rows } = await tx.query(
    `SELECT t.id, t.title, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate", p.id AS "projectId", p.name AS "projectName", p.city
       FROM project_tasks t JOIN projects p ON p.id = t.project_id
      WHERE NOT t.is_done AND t.due_date IS NOT NULL AND p.archived_at IS NULL
      ORDER BY t.due_date, lower(p.name), t.sort_order`,
  );
  return rows;
}

export async function getProject(tx, id) {
  const project = (await tx.query(`SELECT ${PROJECT_COLUMNS} FROM projects p WHERE p.id = $1`, [id])).rows[0];
  if (!project) throw new HttpError(404, 'project_not_found');
  const tasks = (await tx.query(`SELECT ${TASK_COLUMNS} FROM project_tasks WHERE project_id = $1 ORDER BY sort_order, created_at`, [id])).rows;
  return { ...project, tasks };
}

export async function createProject(tx, ctx, input) {
  const clean = await cleanProject(tx, { ...input, archived: undefined });
  if (!clean.name) throw invalid('Enter a job name.');
  const columns = ['company_id', 'created_by', ...Object.keys(clean)];
  const values = [ctx.companyId, ctx.userId, ...Object.values(clean)];
  try {
    const { rows } = await tx.query(
      `INSERT INTO projects (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      values,
    );
    // Start the schedule from the company's starter steps, without dates.
    await tx.query(
      `INSERT INTO project_tasks (company_id, project_id, title, sort_order)
       SELECT $1, $2, label, row_number() OVER (ORDER BY sort_order, label) - 1
         FROM status_options WHERE kind = 'step'`,
      [ctx.companyId, rows[0].id],
    );
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'project.created', target: clean.name });
    return getProject(tx, rows[0].id);
  } catch (err) {
    throw explain(err);
  }
}

export async function updateProject(tx, ctx, id, input) {
  const { archived, ...clean } = await cleanProject(tx, input);
  // Column names come from TEXT_FIELDS and the fixed names above, never from
  // the request, so building the SET list from them is safe.
  const sets = Object.keys(clean).map((column, i) => `${column} = $${i + 2}`);
  if (archived !== undefined) sets.push(archived ? 'archived_at = COALESCE(archived_at, now())' : 'archived_at = NULL');
  if (sets.length === 0) return getProject(tx, id);
  try {
    const { rows } = await tx.query(
      `UPDATE projects SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING name`,
      [id, ...Object.values(clean)],
    );
    if (rows.length === 0) throw new HttpError(404, 'project_not_found');
    const action = archived === true ? 'project.archived' : archived === false ? 'project.restored' : 'project.updated';
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action, target: rows[0].name, detail: { fields: Object.keys(clean) } });
    return getProject(tx, id);
  } catch (err) {
    throw explain(err);
  }
}

function cleanTitle(title) {
  const value = typeof title === 'string' ? title.trim() : '';
  if (value.length < 1 || value.length > 200) throw new HttpError(400, 'invalid_task', 'Enter a checklist item of 1 to 200 characters.');
  return value;
}

export async function addTask(tx, ctx, projectId, { title, dueDate }) {
  const clean = cleanTitle(title);
  const due = cleanDay(dueDate, 'Due date') ?? null;
  // The job must be visible to this company before anything is attached to it.
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) {
    throw new HttpError(404, 'project_not_found');
  }
  // New items go to the end of the list.
  const { rows } = await tx.query(
    `INSERT INTO project_tasks (company_id, project_id, title, due_date, sort_order)
     VALUES ($1, $2, $3, $4, (SELECT COALESCE(max(sort_order), -1) + 1 FROM project_tasks WHERE project_id = $2))
     RETURNING ${TASK_COLUMNS}`,
    [ctx.companyId, projectId, clean, due],
  );
  return rows[0];
}

export async function updateTask(tx, id, { title, isDone, dueDate }) {
  if (isDone !== undefined && typeof isDone !== 'boolean') throw new HttpError(400, 'invalid_task', 'Done must be true or false.');
  const due = cleanDay(dueDate, 'Due date');
  const { rows } = await tx.query(
    `UPDATE project_tasks SET
        title = COALESCE($2, title), is_done = COALESCE($3, is_done),
        due_date = CASE WHEN $4 THEN $5::date ELSE due_date END
      WHERE id = $1 RETURNING ${TASK_COLUMNS}`,
    [id, title === undefined ? null : cleanTitle(title), isDone ?? null, due !== undefined, due ?? null],
  );
  if (rows.length === 0) throw new HttpError(404, 'task_not_found');
  return rows[0];
}

export async function deleteTask(tx, id) {
  const { rows } = await tx.query('DELETE FROM project_tasks WHERE id = $1 RETURNING id', [id]);
  if (rows.length === 0) throw new HttpError(404, 'task_not_found');
}
