// src/services/projects.js
// Jobs and their checklist items: the job board. Serves /api/projects and
// /api/tasks in src/app.js, shown by the Jobs screens in public/app.js.
// Reads/writes: projects, project_tasks, status_options (labels and starter
// schedule steps, read only), audit_log. Schema: 0007, 0009, 0010, 0012, 0013, 0015, 0035, 0036.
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
import { linkJobClient, saveJobClientAddress } from './clients.js';
import { linkJobCoordinator } from './coordinators.js';
import { recordAudit } from './audit.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// [API field, column, longest text allowed]. Lengths match the CHECK
// constraints in 0007_projects.sql.
const TEXT_FIELDS = [
  ['jobNumber', 'job_number', 30],
  ['name', 'name', 120],
  ['clientName', 'client_name', 120],
  ['address', 'address', 200],
  ['city', 'city', 80],
  ['state', 'state', 40],
  ['zip', 'zip', 12],
  ['clientPm', 'client_pm', 120],
  ['clientPmPhone', 'client_pm_phone', 40],
  ['clientPhone', 'client_phone', 40],
  ['clientEmail', 'client_email', 200],
  ['clientPmEmail', 'client_pm_email', 200],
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
  p.id, p.job_number AS "jobNumber", p.name, p.client_name AS "clientName", p.client_id AS "clientId", p.address,
  p.city, p.state, p.zip, p.client_pm AS "clientPm", p.client_pm_phone AS "clientPmPhone", p.client_phone AS "clientPhone", p.client_email AS "clientEmail", p.client_pm_email AS "clientPmEmail", p.group_id AS "groupId", p.phase_id AS "phaseId", p.type_id AS "typeId",
  p.signature_status_id AS "signatureStatusId", to_char(p.start_date, 'YYYY-MM-DD') AS "startDate", p.dropbox_folder AS "dropboxFolder",
  to_char(p.end_date, 'YYYY-MM-DD') AS "endDate", to_char(p.awarded_on, 'YYYY-MM-DD') AS "awardedOn", to_char(p.walkthrough_date, 'YYYY-MM-DD') AS "walkthroughDate",
  p.notes, p.archived_at IS NOT NULL AS archived,
  -- Tabs this job leaves out (0063).
  p.hidden_tabs AS "hiddenTabs",
  -- bid, job or lost (0056), and what was learned when a bid was lost.
  p.stage, p.lost_price_cents::float8 AS "lostPriceCents", p.lost_to AS "lostTo", p.lost_reason AS "lostReason", to_char(p.lost_on, 'YYYY-MM-DD') AS "lostOn",
  -- The job's coordinator (0039). Row-level security on coordinators leaves these empty for
  -- crew and outside collaborators, who have no access to that list.
  p.coordinator_id AS "coordinatorId",
  (SELECT k.name FROM coordinators k WHERE k.id = p.coordinator_id) AS "coordinatorName",
  (SELECT k.organization FROM coordinators k WHERE k.id = p.coordinator_id) AS "coordinatorOrganization",
  (SELECT k.phone FROM coordinators k WHERE k.id = p.coordinator_id) AS "coordinatorPhone",
  (SELECT k.email FROM coordinators k WHERE k.id = p.coordinator_id) AS "coordinatorEmail"`;

// "tracksOrder": the step is an order or a delivery (floor, fixtures, "Order
// graphics"), told from its title so imported and typed steps behave alike;
// "Change Order" is not one. Such a step carries an order status on the board.
// "dateKind": what the step's date means (0043). 'due' is a reminder or deadline (it can be late and
// shows on the Dashboard); 'noted' only records when something happened and is never late.
const TASK_COLUMNS = `id, title, is_done AS "isDone", to_char(due_date, 'YYYY-MM-DD') AS "dueDate", to_char(due_time, 'HH24:MI') AS "dueTime", date_kind AS "dateKind", sort_order AS "sortOrder",
  order_status AS "orderStatus", (title ~* '(floor|fixture|deliver)' OR title ~* '^order') AS "tracksOrder",
  assigned_to AS "assigneeId", (SELECT COALESCE(NULLIF(u.full_name, ''), u.email) FROM users u WHERE u.id = assigned_to) AS "assigneeName"`;
const ORDER_STATUSES = ['paid', 'ordered', 'in_transit', 'delivered'];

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
 * When a step happens: a day and a time of day, set together or cleared
 * together. A time is required with a day because crew plan around it ("the
 * floor arrives at 7:00 AM"); both are wall-clock at the job site.
 * @returns {{ date: string|null, time: string|null } | undefined} undefined when not sent
 */
function cleanWhen(dueDate, dueTime) {
  const date = cleanDay(dueDate, 'Date');
  if (date === undefined) {
    if (dueTime !== undefined) throw new HttpError(400, 'invalid_task', 'Send the date with the time.');
    return undefined;
  }
  if (date === null) return { date: null, time: null };
  // A day normally comes with a time, because crew plan around it. An explicit
  // null says "no time on purpose": the job board edits imported steps, which
  // carry a day only, and must not invent an hour for them.
  if (dueTime === null) return { date, time: null };
  if (typeof dueTime !== 'string' || !TIME.test(dueTime)) throw new HttpError(400, 'time_required', 'Add a time of day for this step.');
  return { date, time: dueTime };
}

/**
 * Validates the fields a request may set on a job. Only fields that are
 * present are returned, so the same function serves create and partial update.
 * @returns {Record<string, any>} column name -> clean value
 */
// The job page's tabs that a job may leave out (0063); the keys match public/app.js jobScreen.
export const OPTIONAL_TABS = ['schedule', 'plans', 'rfis', 'submittals', 'money', 'bid', 'files', 'mail'];

async function cleanProject(tx, input) {
  const out = {};
  for (const [key, column, max] of TEXT_FIELDS) {
    const raw = input[key];
    if (raw === undefined) continue;
    if (raw !== null && typeof raw !== 'string') throw invalid('Job details must be text.');
    const value = (raw ?? '').trim();
    if (value.length > max) throw invalid('One of the job details is too long. Shorten it and try again.');
    if (key === 'name' && value.length < 1) throw invalid('Enter a job name.');
    // Emails are optional; a filled one must at least look like an address so a typo is caught here.
    if (key.endsWith('Email') && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw invalid('Enter a valid email address, like name@example.com.');
    out[column] = value;
  }
  const start = cleanDay(input.startDate, 'Start date');
  const end = cleanDay(input.endDate, 'End date');
  if (start !== undefined) out.start_date = start;
  if (end !== undefined) out.end_date = end;
  // The day the job was won; it may be before, after or without a construction date.
  const awarded = cleanDay(input.awardedOn, 'Awarded date');
  if (awarded !== undefined) out.awarded_on = awarded;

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
  // Tabs a job can leave out (0063). Job is not one of them: it holds the job's details and always shows.
  if (input.hiddenTabs !== undefined) {
    if (!Array.isArray(input.hiddenTabs) || input.hiddenTabs.some((t) => !OPTIONAL_TABS.includes(t))) throw invalid('Choose tabs from the list.');
    out.hidden_tabs = [...new Set(input.hiddenTabs)];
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
export async function listProjects(tx, { archived = false, stage = 'job' } = {}) {
  const { rows } = await tx.query(
    `SELECT ${PROJECT_COLUMNS},
            (SELECT count(*)::int FROM project_tasks t WHERE t.project_id = p.id) AS "taskCount",
            (SELECT count(*)::int FROM project_tasks t WHERE t.project_id = p.id AND t.is_done) AS "doneCount",
            -- Steps whose day has passed without being done. The company works on Pacific time, so "today" is the Pacific day.
            (SELECT count(*)::int FROM project_tasks t WHERE t.project_id = p.id AND NOT t.is_done AND t.date_kind = 'due'
                AND t.due_date < (now() AT TIME ZONE 'America/Los_Angeles')::date) AS "lateCount",
            n.title AS "nextTitle", to_char(n.due_date, 'YYYY-MM-DD') AS "nextDue", to_char(n.due_time, 'HH24:MI') AS "nextTime",
            -- The person asking is on this job's crew: the Jobs screen's "Mine" chip.
            EXISTS (SELECT 1 FROM project_assignments a WHERE a.project_id = p.id AND a.user_id = app_user_id()) AS mine,
            -- The job's client is archived: the job page's side list leaves it out with finished jobs.
            EXISTS (SELECT 1 FROM clients c WHERE c.id = p.client_id AND c.archived_at IS NOT NULL) AS "clientArchived"
       FROM projects p
       -- The earliest dated step not yet done: the card's "Next" line, or its
       -- "Late" line when that day has passed (the screen compares with today).
       LEFT JOIN LATERAL (
         SELECT t.title, t.due_date, t.due_time FROM project_tasks t
          WHERE t.project_id = p.id AND NOT t.is_done AND t.due_date IS NOT NULL AND t.date_kind = 'due'
          ORDER BY t.due_date, t.due_time NULLS LAST, t.sort_order LIMIT 1) n ON true
      WHERE (p.archived_at IS NOT NULL) = $1 AND p.stage = $2
      -- The queue people set by dragging (0035), then construction date for jobs never placed.
      ORDER BY p.board_order NULLS LAST, p.start_date NULLS LAST, lower(p.name)`,
    [Boolean(archived), ['bid', 'job', 'lost'].includes(stage) ? stage : 'job'],
  );
  return rows;
}

/**
 * Saves the board's queue: the jobs in the order given, first on top. Jobs
 * left out keep their place value, so the caller sends the whole board.
 * Row-level security limits the update to jobs this person may change.
 */
export async function setOrder(tx, ctx, ids) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 2000 || ids.some((id) => !UUID.test(String(id))) || new Set(ids).size !== ids.length) {
    throw new HttpError(400, 'invalid_order', 'That order could not be saved. Refresh and try again.');
  }
  await tx.query('UPDATE projects p SET board_order = t.n FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, n) WHERE p.id = t.id', [ids]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'projects.reordered', target: `${ids.length} jobs` });
}

/**
 * Every dated step that is still open, on jobs that are on the board, in date
 * order: the Schedule tab. No money, so everyone who can see jobs can see it.
 */
export async function listSchedule(tx) {
  const { rows } = await tx.query(
    `SELECT t.id, t.title, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate", to_char(t.due_time, 'HH24:MI') AS "dueTime",
            p.id AS "projectId", p.name AS "projectName", p.address, p.city, p.state, p.zip, p.phase_id AS "phaseId",
            p.client_pm AS "clientPm", p.client_pm_phone AS "clientPmPhone",
            EXISTS (SELECT 1 FROM project_assignments a WHERE a.project_id = p.id AND a.user_id = app_user_id()) AS mine,
            -- The job's client is archived: the job page's side list leaves it out with finished jobs.
            EXISTS (SELECT 1 FROM clients c WHERE c.id = p.client_id AND c.archived_at IS NOT NULL) AS "clientArchived"
       FROM project_tasks t JOIN projects p ON p.id = t.project_id
      WHERE NOT t.is_done AND t.due_date IS NOT NULL AND t.date_kind = 'due' AND p.archived_at IS NULL
      ORDER BY t.due_date, t.due_time NULLS LAST, lower(p.name), t.sort_order`,
  );
  return rows;
}

export async function getProject(tx, id) {
  const project = (await tx.query(`SELECT ${PROJECT_COLUMNS} FROM projects p WHERE p.id = $1`, [id])).rows[0];
  if (!project) throw new HttpError(404, 'project_not_found');
  const tasks = (await tx.query(`SELECT ${TASK_COLUMNS} FROM project_tasks WHERE project_id = $1 ORDER BY due_date NULLS LAST, due_time NULLS LAST, sort_order, created_at`, [id])).rows;
  return { ...project, tasks };
}

export async function createProject(tx, ctx, input) {
  const clean = await cleanProject(tx, { ...input, archived: undefined, stage: undefined });
  if (!clean.name) throw invalid('Enter a job name.');
  // A bid (0056) is a job not won yet: it gets no construction steps until it is won (startJob).
  const isBid = input?.stage === 'bid';
  const columns = ['company_id', 'created_by', ...Object.keys(clean), ...(isBid ? ['stage'] : [])];
  const values = [ctx.companyId, ctx.userId, ...Object.values(clean), ...(isBid ? ['bid'] : [])];
  try {
    const { rows } = await tx.query(
      `INSERT INTO projects (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      values,
    );
    // Start the schedule from the company's starter steps, without dates (a bid gets them when it is won).
    if (!isBid) await starterSteps(tx, ctx.companyId, rows[0].id);
    // The client typed on the job becomes (or joins) a client record (0024).
    await linkJobClient(tx, ctx, rows[0].id);
    await saveJobClientAddress(tx, ctx, rows[0].id, input.mailingAddress);
    if (input.coordinatorName !== undefined) await linkJobCoordinator(tx, ctx, rows[0].id, input.coordinatorName);
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'project.created', target: clean.name });
    return getProject(tx, rows[0].id);
  } catch (err) {
    throw explain(err);
  }
}

/** Gives a job the company's starter steps, without dates. Names the company: it also runs as the system. */
async function starterSteps(tx, companyId, projectId) {
  await tx.query(
    `INSERT INTO project_tasks (company_id, project_id, title, sort_order)
     SELECT $1, $2, label, row_number() OVER (ORDER BY sort_order, label) - 1
       FROM status_options WHERE kind = 'step' AND company_id = $1`,
    [companyId, projectId],
  );
}

/**
 * A bid (or a lost one) is won and becomes a job: stage 'job', awarded today (Pacific time) unless an awarded day is
 * already set, and the starter steps if it has none. Called by "Won" and, as the system, when the client approves
 * the proposal (src/services/estimates.js approveEstimate). @returns whether it changed
 */
export async function startJob(tx, companyId, projectId) {
  const done = await tx.query(
    `UPDATE projects SET stage = 'job', awarded_on = COALESCE(awarded_on, (now() AT TIME ZONE 'America/Los_Angeles')::date), updated_at = now()
      WHERE id = $1 AND company_id = $2 AND stage <> 'job' RETURNING id`,
    [projectId, companyId],
  );
  if (done.rows.length === 0) return false;
  if ((await tx.query('SELECT 1 FROM project_tasks WHERE project_id = $1 LIMIT 1', [projectId])).rows.length === 0) await starterSteps(tx, companyId, projectId);
  return true;
}

/** "Won": the bid becomes a job. */
export async function winBid(tx, ctx, id) {
  const p = (await tx.query('SELECT name, stage FROM projects WHERE id = $1', [id])).rows[0];
  if (!p) throw new HttpError(404, 'project_not_found');
  if (p.stage === 'job') throw new HttpError(409, 'already_job', 'This is already a job.');
  await startJob(tx, ctx.companyId, id);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'bid.won', target: p.name });
  return getProject(tx, id);
}

/** "Lost": another company got it. Keeps the winning price (cents), who won and why, when known. */
export async function loseBid(tx, ctx, id, input) {
  const p = (await tx.query('SELECT name, stage FROM projects WHERE id = $1', [id])).rows[0];
  if (!p) throw new HttpError(404, 'project_not_found');
  if (p.stage !== 'bid') throw new HttpError(409, 'not_bid', 'Only an open bid can be marked lost.');
  const price = input?.priceCents ?? null;
  if (price !== null && (!Number.isSafeInteger(price) || price < 0 || price > 100000000000)) throw invalid('Enter the winning price as an amount.');
  const to = typeof input?.to === 'string' ? input.to.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const reason = typeof input?.reason === 'string' ? input.reason.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  await tx.query(
    `UPDATE projects SET stage = 'lost', lost_price_cents = $2, lost_to = NULLIF($3, ''), lost_reason = NULLIF($4, ''),
            lost_on = (now() AT TIME ZONE 'America/Los_Angeles')::date, updated_at = now() WHERE id = $1`,
    [id, price, to, reason],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'bid.lost', target: p.name });
  return getProject(tx, id);
}

/** A lost bid opened again (it came back, or was marked lost by mistake). */
export async function reopenBid(tx, ctx, id) {
  const done = await tx.query(`UPDATE projects SET stage = 'bid', updated_at = now() WHERE id = $1 AND stage = 'lost' RETURNING name`, [id]);
  if (done.rows.length === 0) throw new HttpError(409, 'not_lost', 'Only a lost bid can be opened again.');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'bid.reopened', target: done.rows[0].name });
  return getProject(tx, id);
}

export async function updateProject(tx, ctx, id, input) {
  const { archived, ...clean } = await cleanProject(tx, input);
  // Column names come from TEXT_FIELDS and the fixed names above, never from
  // the request, so building the SET list from them is safe.
  const sets = Object.keys(clean).map((column, i) => `${column} = $${i + 2}`);
  if (archived !== undefined) sets.push(archived ? 'archived_at = COALESCE(archived_at, now())' : 'archived_at = NULL');
  // The coordinator is a link to a record of its own (0039), not a column typed on the job.
  if (input.coordinatorName !== undefined) {
    if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [id])).rows.length === 0) throw new HttpError(404, 'project_not_found');
    await linkJobCoordinator(tx, ctx, id, input.coordinatorName);
  }
  // The Mailing address belongs to the job's client (clients.js saveJobClientAddress), so it may be the only change.
  if (sets.length === 0) {
    await saveJobClientAddress(tx, ctx, id, input.mailingAddress);
    return getProject(tx, id);
  }
  try {
    const { rows } = await tx.query(
      `UPDATE projects SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING name`,
      [id, ...Object.values(clean)],
    );
    if (rows.length === 0) throw new HttpError(404, 'project_not_found');
    if ('client_name' in clean) await linkJobClient(tx, ctx, id);
    // The end date follows the status (owner, 2026-12-24; nobody types it): a job moved to a finished status (Complete,
    // Completed, Done, Closed, or one marked closed) gets today's date, Pacific time, if it has none; a job moved back to
    // an open status loses it. Reports > Profit by job lists the jobs completed in a period by this date.
    if ('group_id' in clean || 'phase_id' in clean) {
      await tx.query(
        `UPDATE projects p SET end_date = CASE WHEN done THEN COALESCE(p.end_date, (now() AT TIME ZONE 'America/Los_Angeles')::date) END
           FROM (SELECT EXISTS (SELECT 1 FROM status_options s JOIN projects q ON q.id = $1 WHERE s.company_id = q.company_id
             AND s.id IN (q.group_id, q.phase_id) AND (s.is_closed OR s.label ~* '^\\s*(complete|completed|done|closed)\\s*$')) AS done) f
          WHERE p.id = $1`,
        [id],
      );
    }
    await saveJobClientAddress(tx, ctx, id, input.mailingAddress);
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

/** A step's person (0051): null, or an active member of this company. Row-level security limits memberships to this company. */
async function cleanAssignee(tx, assigneeId) {
  if (assigneeId === undefined || assigneeId === null || assigneeId === '') return assigneeId === undefined ? undefined : null;
  if (!UUID.test(String(assigneeId)) || (await tx.query("SELECT 1 FROM memberships WHERE user_id = $1 AND status = 'active'", [assigneeId])).rows.length === 0) {
    throw new HttpError(400, 'invalid_task', 'Choose someone on your team.');
  }
  return assigneeId;
}

export async function addTask(tx, ctx, projectId, { title, dueDate, dueTime, assigneeId }) {
  const clean = cleanTitle(title);
  const when = cleanWhen(dueDate ?? null, dueTime) ?? { date: null, time: null };
  const who = (await cleanAssignee(tx, assigneeId)) ?? null;
  // The job must be visible to this company before anything is attached to it.
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) {
    throw new HttpError(404, 'project_not_found');
  }
  // New items go to the end of the list.
  const { rows } = await tx.query(
    `INSERT INTO project_tasks (company_id, project_id, title, due_date, due_time, assigned_to, sort_order)
     VALUES ($1, $2, $3, $4, $5::time, $6, (SELECT COALESCE(max(sort_order), -1) + 1 FROM project_tasks WHERE project_id = $2))
     RETURNING ${TASK_COLUMNS}`,
    [ctx.companyId, projectId, clean, when.date, when.time, who],
  );
  return rows[0];
}

export async function updateTask(tx, id, { title, isDone, dueDate, dueTime, orderStatus, dateKind, assigneeId }) {
  if (dateKind !== undefined && !['due', 'noted'].includes(dateKind)) throw new HttpError(400, 'invalid_task', 'A date is either due or noted.');
  if (isDone !== undefined && typeof isDone !== 'boolean') throw new HttpError(400, 'invalid_task', 'Done must be true or false.');
  if (orderStatus !== undefined && orderStatus !== null && !ORDER_STATUSES.includes(orderStatus)) throw new HttpError(400, 'invalid_task', 'Choose paid, ordered, in transit or delivered.');
  const when = cleanWhen(dueDate, dueTime);
  const who = await cleanAssignee(tx, assigneeId);
  // A delivered order is a finished step: nobody should have to tick it as well.
  const done = orderStatus === 'delivered' ? true : isDone ?? null;
  const { rows } = await tx.query(
    `UPDATE project_tasks SET
        title = COALESCE($2, title), is_done = COALESCE($3, is_done),
        due_date = CASE WHEN $4 THEN $5::date ELSE due_date END,
        due_time = CASE WHEN $4 THEN $6::time ELSE due_time END,
        -- A date someone picks is a reminder ('due') unless the same request says otherwise; the kind alone can be switched too.
        date_kind = COALESCE($9, CASE WHEN $4 THEN 'due' ELSE date_kind END),
        order_status = CASE WHEN $7 THEN $8 ELSE order_status END,
        assigned_to = CASE WHEN $10 THEN $11::uuid ELSE assigned_to END
      WHERE id = $1 RETURNING ${TASK_COLUMNS}`,
    [id, title === undefined ? null : cleanTitle(title), done, when !== undefined, when?.date ?? null, when?.time ?? null, orderStatus !== undefined, orderStatus ?? null, dateKind ?? null, who !== undefined, who ?? null],
  );
  if (rows.length === 0) throw new HttpError(404, 'task_not_found');
  return rows[0];
}

export async function deleteTask(tx, id) {
  const { rows } = await tx.query('DELETE FROM project_tasks WHERE id = $1 RETURNING id', [id]);
  if (rows.length === 0) throw new HttpError(404, 'task_not_found');
}

// --- Who is on a job -------------------------------------------------------------
// Used two ways: the job page shows the crew, and a crew member whose scope
// is "assigned jobs only" sees just the jobs listed here for them (enforced
// by row-level security in 0012, not by these functions).

/** Active members of the company, each marked on or off this job. */
export async function listCrew(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  const { rows } = await tx.query(
    `SELECT u.id AS "userId", COALESCE(NULLIF(u.full_name, ''), u.email) AS name, m.role, m.job_scope AS "jobScope",
            EXISTS (SELECT 1 FROM project_assignments a WHERE a.project_id = $1 AND a.user_id = u.id) AS assigned
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.status = 'active'
      ORDER BY lower(COALESCE(NULLIF(u.full_name, ''), u.email))`,
    [projectId],
  );
  return rows;
}

export async function assign(tx, ctx, projectId, userId) {
  const project = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!project) throw new HttpError(404, 'project_not_found');
  // Only an active member of this company; another company's person is simply not found.
  if ((await tx.query("SELECT 1 FROM memberships WHERE user_id = $1 AND status = 'active'", [userId])).rows.length === 0) {
    throw new HttpError(404, 'member_not_found');
  }
  await tx.query('INSERT INTO project_assignments (company_id, project_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [ctx.companyId, projectId, userId]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'project.crew_added', target: project.name, detail: { userId } });
}

export async function unassign(tx, ctx, projectId, userId) {
  const { rows } = await tx.query(
    'DELETE FROM project_assignments a USING projects p WHERE p.id = a.project_id AND a.project_id = $1 AND a.user_id = $2 RETURNING p.name',
    [projectId, userId],
  );
  if (rows.length > 0) await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'project.crew_removed', target: rows[0].name, detail: { userId } });
}
