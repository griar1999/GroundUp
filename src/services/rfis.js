// src/services/rfis.js
// RFIs (requests for information) on a job: a numbered question about the plans (RFI-001, ...), who asked it, the
// plan sheet it is about, who it is waiting on, and the answer. Serves a job's RFIs tab, the sub's RFI page and the
// engineer's answer page (public/app.js) through /api/projects/:id/rfis, /api/rfis/*, /api/public/rfi/:token* and
// /api/public/rfi-ask/:token* (src/app.js). Reads and writes rfis and rfi_links (db/migrations/0059_rfis.sql);
// reads subs and subcontracts (0055) and job files (src/services/files.js). E-mails are built in src/services/email.js
// and sent by the routes after the work is saved.
//
// How an RFI moves (owner, 2026-12-10):
//   * A sub asks on their private link for the job, or the company enters one (for a sub, or typed "from" name).
//   * The company answers it itself, which settles it (closed), or sends it to the engineer or architect, who
//     answers on a private link of their own. Their answer comes back as 'answered' for the company to accept
//     (it may be edited first), which closes it. The sub sees an answer only once it is closed, so an engineer's
//     answer is never passed on unread.
//   * An answer can carry a cost or schedule impact; with a cost impact the company can add a change order to the
//     sub's subcontract from the RFI (src/services/bids.js addChange, through the existing route).
//   * Days are Pacific time; a due date is a calendar day.
//
// Security: projects.edit to see or change RFIs (owner, office, PMs); naming a sub or making a sub's link also needs
// the sub list, which is money people's (0055 row-level security). Subs and engineers have no login: their side
// runs as the system, limited here to the one job and sub (rfi_links) or the one RFI their link names, and only a
// scrambled copy of each link's secret is stored.

import { withSystem } from '../db/tenant.js';
import { HttpError, isUniqueViolation } from '../errors.js';
import { randomToken, sha256Hex } from '../auth/sessions.js';
import { recordAudit, firstInWhile } from './audit.js';

// A sub's link lasts the length of a job; an engineer's answer link a month.
export const SUB_LINK_DAYS = 180;
export const ENGINEER_LINK_DAYS = 30;
// A sub's page is open to anyone holding the link, so it can add at most this many RFIs a day.
const SUB_DAILY_LIMIT = 20;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const invalid = (message) => new HttpError(400, 'invalid_rfi', message);
const notFound = () => new HttpError(404, 'rfi_not_found');
const line = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const block = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** RFI-007: how an RFI is named everywhere. */
export const rfiLabel = (n) => `RFI-${String(n).padStart(3, '0')}`;

function day(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T12:00:00Z`))) throw invalid('Enter a valid due date.');
  return value;
}

// Only files of this job may be sent with an RFI.
async function checkFiles(tx, projectId, input) {
  const ids = [...new Set(Array.isArray(input) ? input : [])];
  if (ids.length > 20 || ids.some((id) => typeof id !== 'string' || !UUID.test(id))) throw invalid('Choose the files again.');
  if (ids.length === 0) return ids;
  const found = (await tx.query('SELECT count(*)::int AS n FROM files WHERE project_id = $1 AND id = ANY($2::uuid[])', [projectId, ids])).rows[0].n;
  if (found !== ids.length) throw invalid('One of those files is not on this job.');
  return ids;
}

const COLUMNS = `r.id, r.project_id AS "projectId", r.number, r.subject, r.question, r.sheet, r.sub_id AS "subId", r.from_name AS "fromName",
  r.status, r.waiting_on AS "waitingOn", to_char(r.due_on, 'YYYY-MM-DD') AS "dueOn", r.answer, r.answered_by AS "answeredBy", r.answered_at AS "answeredAt",
  r.cost_impact AS "costImpact", r.schedule_impact AS "scheduleImpact", r.file_ids AS "fileIds", r.engineer_name AS "engineerName",
  r.engineer_email AS "engineerEmail", r.engineer_sent_at AS "engineerSentAt", r.created_at AS "createdAt", r.closed_at AS "closedAt"`;

/**
 * The job's RFIs, newest number first. subcontractId: the asking sub's subcontract on this job, for a change order
 * (null for people without money rights, whom row-level security does not show subcontracts).
 */
export async function listRfis(tx, projectId) {
  const rows = (await tx.query(
    `SELECT ${COLUMNS}, (SELECT s.id FROM subcontracts s WHERE s.project_id = r.project_id AND s.sub_id = r.sub_id ORDER BY s.created_at LIMIT 1) AS "subcontractId"
       FROM rfis r WHERE r.project_id = $1 ORDER BY r.number DESC`,
    [projectId],
  )).rows;
  return rows.map((r) => ({ ...r, label: rfiLabel(r.number) }));
}

async function needRfi(tx, id) {
  const r = (await tx.query(`SELECT ${COLUMNS}, p.name AS "jobName" FROM rfis r JOIN projects p ON p.id = r.project_id WHERE r.id = $1`, [id])).rows[0];
  if (!r) throw notFound();
  return { ...r, label: rfiLabel(r.number) };
}

// The next number on the job. Two RFIs added at once can pick the same number; the unique index refuses the second,
// which then takes the next one.
async function insertNumbered(tx, values) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await tx.query('SAVEPOINT rfi_number');
      const row = (await tx.query(
        `INSERT INTO rfis (company_id, project_id, number, subject, question, sheet, sub_id, from_name, due_on, file_ids, created_by)
         SELECT $1, $2, coalesce(max(number), 0) + 1, $3, $4, $5, $6, $7, $8, $9, $10 FROM rfis WHERE project_id = $2
         RETURNING id, number`,
        values,
      )).rows[0];
      await tx.query('RELEASE SAVEPOINT rfi_number');
      return row;
    } catch (err) {
      await tx.query('ROLLBACK TO SAVEPOINT rfi_number');
      if (!isUniqueViolation(err) || attempt === 2) throw err;
    }
  }
  throw new HttpError(409, 'rfi_busy', 'Try again.');
}

function readQuestion(input) {
  const subject = line(input?.subject, 160);
  if (!subject) throw invalid('Enter what the question is about.');
  const question = block(input?.question, 4000);
  if (!question) throw invalid('Enter the question.');
  return { subject, question, sheet: line(input?.sheet, 80) };
}

/** The company enters an RFI: from one of its subs (subId), or from a typed name. */
export async function createRfi(tx, ctx, projectId, input) {
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  const q = readQuestion(input);
  let subId = null;
  let fromName = line(input?.fromName, 120);
  if (input?.subId) {
    if (typeof input.subId !== 'string' || !UUID.test(input.subId)) throw invalid('Choose the subcontractor again.');
    const sub = (await tx.query('SELECT id, name FROM subs WHERE id = $1', [input.subId])).rows[0];
    if (!sub) throw invalid('Choose the subcontractor again.');
    subId = sub.id;
    fromName = sub.name;
  }
  const fileIds = await checkFiles(tx, projectId, input?.fileIds);
  const made = await insertNumbered(tx, [ctx.companyId, projectId, q.subject, q.question, q.sheet, subId, fromName, day(input?.dueOn), fileIds, ctx.userId]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'rfi.created', target: `${job.name}: ${rfiLabel(made.number)}` });
  return needRfi(tx, made.id);
}

/** Changes the question's details, its due date, files, impacts, or reopens / closes it. */
export async function updateRfi(tx, ctx, id, input) {
  const r = await needRfi(tx, id);
  const q = readQuestion({ subject: input?.subject ?? r.subject, question: input?.question ?? r.question, sheet: input?.sheet ?? r.sheet });
  const dueOn = input?.dueOn === undefined ? r.dueOn : day(input.dueOn);
  const fileIds = input?.fileIds === undefined ? r.fileIds : await checkFiles(tx, r.projectId, input.fileIds);
  const flag = (v, was) => (v === undefined ? was : v === true);
  let { status } = r;
  if (input?.status !== undefined) {
    if (!['open', 'closed'].includes(input.status)) throw invalid('An RFI is reopened or closed.');
    status = input.status;
  }
  await tx.query(
    `UPDATE rfis SET subject = $2, question = $3, sheet = $4, due_on = $5, file_ids = $6, cost_impact = $7, schedule_impact = $8, status = $9,
            closed_at = CASE WHEN $9 = 'closed' THEN coalesce(closed_at, now()) ELSE NULL END,
            waiting_on = CASE WHEN $9 = 'open' AND status <> 'open' THEN 'us' ELSE waiting_on END
      WHERE id = $1`,
    [id, q.subject, q.question, q.sheet, dueOn, fileIds, flag(input?.costImpact, r.costImpact), flag(input?.scheduleImpact, r.scheduleImpact), status],
  );
  if (status !== r.status) await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: `rfi.${status === 'closed' ? 'closed' : 'reopened'}`, target: `${r.jobName}: ${r.label}` });
  return needRfi(tx, id);
}

/**
 * The company's answer: its own, or the engineer's answer accepted (and perhaps edited). Either way the RFI is
 * settled and the sub who asked may now read it. @returns the RFI, and the sub's id for the route's e-mail
 */
export async function answerRfi(tx, ctx, id, input, answeredByName) {
  const r = await needRfi(tx, id);
  const answer = block(input?.answer, 4000);
  if (!answer) throw invalid('Enter the answer.');
  // An accepted engineer's answer keeps their name; the company's own answer is signed by whoever typed it.
  const by = r.status === 'answered' && answer === r.answer ? r.answeredBy : line(answeredByName, 120);
  await tx.query(
    `UPDATE rfis SET answer = $2, answered_by = $3, answered_at = coalesce(CASE WHEN $3 = answered_by THEN answered_at END, now()),
            status = 'closed', waiting_on = 'us', closed_at = now(),
            cost_impact = coalesce($4, cost_impact), schedule_impact = coalesce($5, schedule_impact)
      WHERE id = $1`,
    [id, answer, by, typeof input?.costImpact === 'boolean' ? input.costImpact : null, typeof input?.scheduleImpact === 'boolean' ? input.scheduleImpact : null],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'rfi.answered', target: `${r.jobName}: ${r.label}` });
  return needRfi(tx, id);
}

export async function deleteRfi(tx, ctx, id) {
  const r = await needRfi(tx, id);
  await tx.query('DELETE FROM rfis WHERE id = $1', [id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'rfi.deleted', target: `${r.jobName}: ${r.label}` });
}

/**
 * Sends the RFI to the engineer or architect: a new private link (an earlier one stops working), and the RFI now
 * waits on them. @returns the RFI and the link's secret, for the e-mail only
 */
export async function sendToEngineer(tx, ctx, id, input) {
  const r = await needRfi(tx, id);
  if (r.status === 'closed') throw new HttpError(409, 'rfi_closed', 'This RFI is closed. Reopen it first.');
  const email = line(input?.email, 254).toLowerCase();
  if (!EMAIL.test(email)) throw invalid("Enter the engineer's e-mail address.");
  const name = line(input?.name, 120);
  const token = randomToken();
  await tx.query(
    `UPDATE rfis SET engineer_name = $2, engineer_email = $3, engineer_token_hash = $4, engineer_expires_at = now() + make_interval(days => $5),
            engineer_sent_at = now(), waiting_on = 'engineer', status = 'open'
      WHERE id = $1`,
    [id, name, email, await sha256Hex(token), ENGINEER_LINK_DAYS],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'rfi.sent', target: `${r.jobName}: ${r.label} to ${email}` });
  return { rfi: await needRfi(tx, id), token };
}

// --- Sub links -----------------------------------------------------------------------------------------------------

/** Which of the company's subs have an RFI link on this job (names need the sub list: money people only). */
export async function listLinks(tx, projectId) {
  return (await tx.query(
    `SELECT l.sub_id AS "subId", s.name AS "subName", s.email, l.created_at AS "createdAt", l.expires_at AS "expiresAt"
       FROM rfi_links l JOIN subs s ON s.id = l.sub_id WHERE l.project_id = $1 ORDER BY s.name`,
    [projectId],
  )).rows;
}

/** Makes (or replaces) a sub's private RFI link for the job. @returns the secret, for the e-mail only */
export async function makeLink(tx, ctx, projectId, input) {
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  if (typeof input?.subId !== 'string' || !UUID.test(input.subId)) throw invalid('Choose the subcontractor.');
  const sub = (await tx.query('SELECT id, name, email FROM subs WHERE id = $1 AND NOT archived', [input.subId])).rows[0];
  if (!sub) throw invalid('Choose the subcontractor again.');
  const token = randomToken();
  await tx.query(
    `INSERT INTO rfi_links (company_id, project_id, sub_id, token_hash, expires_at, created_by) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6)
     ON CONFLICT (project_id, sub_id) DO UPDATE SET token_hash = $4, expires_at = now() + make_interval(days => $5), created_by = $6`,
    [ctx.companyId, projectId, sub.id, await sha256Hex(token), SUB_LINK_DAYS, ctx.userId],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'rfi.link', target: `${job.name}: ${sub.name}` });
  return { token, subName: sub.name, email: sub.email, jobName: job.name };
}

/** The sub's e-mail, for telling them their RFI is answered. Runs as the system: a PM may answer without money rights. */
export async function subEmail(db, companyId, subId) {
  if (!subId) return '';
  return withSystem(db, async (tx) => (await tx.query('SELECT email FROM subs WHERE id = $1 AND company_id = $2', [subId, companyId])).rows[0]?.email ?? '');
}

// --- The sub's page (no login; found by the link's secret) ------------------------------------------------------------

export async function linkByToken(tx, token) {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw notFound();
  const row = (await tx.query(
    `SELECT l.id, l.company_id, l.project_id, l.sub_id, p.name AS job_name, c.name AS company_name, s.name AS sub_name,
            (SELECT u.email FROM users u WHERE u.id = l.created_by) AS creator_email
       FROM rfi_links l JOIN projects p ON p.id = l.project_id JOIN companies c ON c.id = l.company_id JOIN subs s ON s.id = l.sub_id
      WHERE l.token_hash = $1 AND l.expires_at > now()
        -- An archived sub, or an archived job, closes the link (penetration test, 2026-12-10).
        AND NOT s.archived AND p.archived_at IS NULL`,
    [await sha256Hex(token)],
  )).rows[0];
  if (!row) throw notFound();
  return row;
}

/** The sub's page: the job, and the RFIs this sub asked, with an answer only once the company has settled it. */
export async function subView(db, token) {
  return withSystem(db, async (tx) => {
    const l = await linkByToken(tx, token);
    const rfis = (await tx.query(
      `SELECT number, subject, question, sheet, status, created_at AS "createdAt",
              CASE WHEN status = 'closed' THEN answer ELSE '' END AS answer, CASE WHEN status = 'closed' THEN closed_at END AS "closedAt"
         FROM rfis WHERE project_id = $1 AND sub_id = $2 ORDER BY number DESC`,
      [l.project_id, l.sub_id],
    )).rows;
    return { companyName: l.company_name, jobName: l.job_name, subName: l.sub_name, rfis: rfis.map((r) => ({ ...r, label: rfiLabel(r.number), status: r.status === 'closed' ? 'answered' : 'open' })) };
  });
}

/** The sub asks an RFI. @returns what the route needs to tell the company */
export async function subAsk(db, token, input) {
  return withSystem(db, async (tx) => {
    const l = await linkByToken(tx, token);
    const q = readQuestion(input);
    const today = (await tx.query("SELECT count(*)::int AS n FROM rfis WHERE project_id = $1 AND sub_id = $2 AND created_at > now() - interval '1 day'", [l.project_id, l.sub_id])).rows[0].n;
    if (today >= SUB_DAILY_LIMIT) throw new HttpError(429, 'too_many_rfis', 'That is the most RFIs for one day. Send the rest tomorrow, or call the office.');
    const made = await insertNumbered(tx, [l.company_id, l.project_id, q.subject, q.question, q.sheet, l.sub_id, l.sub_name, null, [], null]);
    await recordAudit(tx, { companyId: l.company_id, actorUserId: null, action: 'rfi.asked', target: `${l.job_name}: ${rfiLabel(made.number)} · ${l.sub_name}` });
    return { companyId: l.company_id, projectId: l.project_id, label: rfiLabel(made.number), subject: q.subject, jobName: l.job_name, subName: l.sub_name, creatorEmail: l.creator_email };
  });
}

// --- The engineer's page (no login; found by the link's secret) --------------------------------------------------------

async function engineerByToken(tx, token, forUpdate = false) {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw notFound();
  const row = (await tx.query(
    `SELECT r.*, p.name AS job_name, c.name AS company_name, (SELECT u.email FROM users u WHERE u.id = r.created_by) AS creator_email
       FROM rfis r JOIN projects p ON p.id = r.project_id JOIN companies c ON c.id = r.company_id
      WHERE r.engineer_token_hash = $1 AND r.engineer_expires_at > now() AND p.archived_at IS NULL${forUpdate ? ' FOR UPDATE OF r' : ''}`,
    [await sha256Hex(token)],
  )).rows[0];
  if (!row) throw notFound();
  return row;
}

/** What the engineer sees: the question, the sheet, the files sent with it, and their answer so far. */
export async function engineerView(db, token) {
  return withSystem(db, async (tx) => {
    const r = await engineerByToken(tx, token);
    const files = r.file_ids.length ? (await tx.query('SELECT id, file_name AS "fileName" FROM files WHERE id = ANY($1::uuid[]) AND project_id = $2 ORDER BY file_name', [r.file_ids, r.project_id])).rows : [];
    return {
      companyName: r.company_name, jobName: r.job_name, label: rfiLabel(r.number), subject: r.subject, question: r.question, sheet: r.sheet,
      dueOn: r.due_on ? new Date(r.due_on).toISOString().slice(0, 10) : null, engineerName: r.engineer_name, files,
      // Their own answer, while the company has not settled the RFI; once closed, the page says so.
      answer: r.answered_by === r.engineer_name || r.answered_by === r.engineer_email ? r.answer : '', closed: r.status === 'closed',
    };
  });
}

/** One of the files sent with the RFI, for the engineer. Nothing else of the job can be reached this way. */
export async function engineerFile(db, token, fileId, store) {
  if (typeof fileId !== 'string' || !UUID.test(fileId)) throw notFound();
  return withSystem(db, async (tx) => {
    const r = await engineerByToken(tx, token);
    if (!r.file_ids.includes(fileId)) throw notFound();
    const row = (await tx.query('SELECT file_name, mime, storage_key FROM files WHERE id = $1 AND project_id = $2', [fileId, r.project_id])).rows[0];
    const bytes = row && await store.get(row.storage_key);
    if (!bytes) throw notFound();
    return { fileName: row.file_name, mime: row.mime, bytes };
  });
}

/** The engineer answers (or changes their answer) until the company closes the RFI. */
export async function engineerAnswer(db, token, input) {
  return withSystem(db, async (tx) => {
    const r = await engineerByToken(tx, token, true);
    if (r.status === 'closed') throw new HttpError(409, 'rfi_closed', 'This RFI has been settled. Thank you.');
    const answer = block(input?.answer, 4000);
    if (!answer) throw invalid('Enter your answer.');
    const by = r.engineer_name || r.engineer_email;
    await tx.query("UPDATE rfis SET answer = $2, answered_by = $3, answered_at = now(), status = 'answered', waiting_on = 'us' WHERE id = $1", [r.id, answer, by]);
    const target = `${r.job_name}: ${rfiLabel(r.number)}`;
    // One e-mail per RFI in 15 minutes, however often the engineer changes the answer (audit.firstInWhile).
    const fresh = await firstInWhile(tx, { companyId: r.company_id, action: 'rfi.engineer_answered', target });
    await recordAudit(tx, { companyId: r.company_id, actorUserId: null, action: 'rfi.engineer_answered', target });
    return { companyId: r.company_id, projectId: r.project_id, label: rfiLabel(r.number), subject: r.subject, jobName: r.job_name, creatorEmail: fresh ? r.creator_email : null };
  });
}
