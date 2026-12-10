// src/services/submittals.js
// Submittals on a job: one item per part of a sub's scope (spec section, title, what it must meet), the packages the
// sub uploads for it (revisions Rev 0, 1, ... each a PDF kept in file storage), and each revision's decision:
// approved, approved as noted, revise and resubmit, or rejected. Serves a job's Submittals tab, the sub's job page
// and the reviewer's page (public/app.js) through /api/projects/:id/submittals, /api/submittals/*,
// /api/public/submittal/:token* and /api/public/rfi-ask/:token/submittals* (src/app.js). Reads and writes submittals
// and submittal_revisions (db/migrations/0060_submittals.sql); reads subs (0055) and the sub's job link (rfi_links,
// 0059, found by src/services/rfis.js linkByToken). Package files go to the storage passed in (the FILES bucket).
// E-mails are built in src/services/email.js and sent by the routes after the work is saved.
//
// How a submittal moves (owner, 2026-12-10):
//   * The company lists the items it needs from a sub (many at once: one per line, a spec section first if known).
//   * The sub uploads a package on their job link (or the company uploads it): it becomes the next revision and
//     the submittal is 'submitted', waiting on the company.
//   * The company decides, or sends the revision to the architect or engineer, who reviews it on a private link;
//     their decision comes back as 'reviewed' for the company to accept (it may change it). The sub then sees the
//     decision and its notes. Revise and resubmit, or rejected, waits on the sub's next revision.
//   * The reader can check a revision against the requirements (src/services/receipts.js checkSubmittal), under
//     the daily reading cap; it is a suggestion shown beside the package, never a decision.
//
// Security: projects.edit (owner, office, PMs); naming a sub needs the sub list (money people, 0055). A sub's
// link reaches only that sub's submittals on that job; a reviewer's link reaches one submittal's latest revision.
// Only scrambled copies of link secrets are stored. A package must be a PDF of at most 25 MB.

import { withSystem } from '../db/tenant.js';
import { HttpError, isUniqueViolation } from '../errors.js';
import { randomToken, sha256Hex } from '../auth/sessions.js';
import { recordAudit, firstInWhile } from './audit.js';
import { linkByToken } from './rfis.js';

export const REVIEWER_LINK_DAYS = 30;
export const MAX_PACKAGE_BYTES = 25 * 1024 * 1024;
export const DECISIONS = ['approved', 'approved_as_noted', 'revise_resubmit', 'rejected'];
export const DECISION_WORDS = { approved: 'Approved', approved_as_noted: 'Approved as noted', revise_resubmit: 'Revise and resubmit', rejected: 'Rejected' };
// A sub's link is open to anyone holding it, so it can upload at most this many packages a day.
const SUB_DAILY_UPLOADS = 30;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// "08 71 00 Door hardware", "087100 Door hardware" or "08 71 00.13 - Door hardware": a spec section, then the title.
const SPEC_LINE = /^(\d{2}\s?\d{2}\s?\d{2}(?:\.\d{1,3})?)\s*[-–:]?\s+(.+)$/;
const invalid = (message) => new HttpError(400, 'invalid_submittal', message);
const notFound = () => new HttpError(404, 'submittal_not_found');
const line = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const block = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** S-007: how a submittal is named everywhere. */
export const submittalLabel = (n) => `S-${String(n).padStart(3, '0')}`;

function day(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T12:00:00Z`))) throw invalid('Enter a valid due date.');
  return value;
}

/** A package must be a PDF (its first bytes say so) of at most 25 MB, with a usable file name. */
function checkPackage(fileName, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw invalid('Choose the package PDF.');
  if (bytes.length > MAX_PACKAGE_BYTES) throw invalid('A package can be up to 25 MB. Split a larger one into parts.');
  if (String.fromCharCode(...bytes.subarray(0, 5)) !== '%PDF-') throw invalid('Only a PDF package can be uploaded.');
  const name = line(String(fileName ?? ''), 200).replace(/[\\/]/g, '_') || 'submittal.pdf';
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

const COLUMNS = `s.id, s.project_id AS "projectId", s.number, s.spec_section AS "specSection", s.title, s.requirements, s.sub_id AS "subId",
  s.from_name AS "fromName", to_char(s.due_on, 'YYYY-MM-DD') AS "dueOn", s.status, s.reviewer_name AS "reviewerName", s.reviewer_email AS "reviewerEmail", s.created_at AS "createdAt"`;
const REV_COLUMNS = `r.id, r.submittal_id AS "submittalId", r.rev, r.file_name AS "fileName", r.size_bytes AS "sizeBytes", r.notes, r.submitted_by AS "submittedBy",
  r.submitted_at AS "submittedAt", r.decision, r.decision_notes AS "decisionNotes", r.decided_by AS "decidedBy", r.decided_at AS "decidedAt",
  r.reviewer_decision AS "reviewerDecision", r.reviewer_notes AS "reviewerNotes", r.reviewer_by AS "reviewerBy", r.reviewer_at AS "reviewerAt",
  r.ai_check AS "aiCheck", r.ai_checked_at AS "aiCheckedAt"`;

/** The job's submittals in number order, each with its revisions, newest first. */
export async function listSubmittals(tx, projectId) {
  const items = (await tx.query(`SELECT ${COLUMNS} FROM submittals s WHERE s.project_id = $1 ORDER BY s.number`, [projectId])).rows;
  const revs = items.length ? (await tx.query(`SELECT ${REV_COLUMNS} FROM submittal_revisions r WHERE r.submittal_id = ANY($1::uuid[]) ORDER BY r.rev DESC`, [items.map((i) => i.id)])).rows : [];
  return items.map((i) => ({ ...i, label: submittalLabel(i.number), revisions: revs.filter((r) => r.submittalId === i.id) }));
}

async function needSubmittal(tx, id) {
  const s = (await tx.query(`SELECT ${COLUMNS}, p.name AS "jobName", s.company_id AS "companyId" FROM submittals s JOIN projects p ON p.id = s.project_id WHERE s.id = $1`, [id])).rows[0];
  if (!s) throw notFound();
  const revisions = (await tx.query(`SELECT ${REV_COLUMNS}, r.storage_key AS "storageKey" FROM submittal_revisions r WHERE r.submittal_id = $1 ORDER BY r.rev DESC`, [id])).rows;
  return { ...s, label: submittalLabel(s.number), revisions };
}

/** What the screens get: the submittal without storage keys. */
function shown(s) {
  const { storageKey, companyId, ...rest } = s; void storageKey; void companyId;
  return { ...rest, revisions: s.revisions.map(({ storageKey: k, ...r }) => (void k, r)) };
}

/**
 * Adds submittals: one ({ title, specSection }) or many ({ lines: "08 71 00 Door hardware\n..." }), all for the same
 * sub (subId) or typed name, due date and requirements. Numbers follow on from the job's last one.
 */
export async function createSubmittals(tx, ctx, projectId, input) {
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  const wanted = typeof input?.lines === 'string'
    ? input.lines.split('\n').map((l) => line(l, 200)).filter(Boolean).map((l) => { const m = SPEC_LINE.exec(l); return m ? { specSection: m[1], title: m[2] } : { specSection: '', title: l }; })
    : [{ specSection: line(input?.specSection, 40), title: line(input?.title, 160) }];
  if (wanted.length < 1 || wanted.length > 100) throw invalid('List 1 to 100 submittals.');
  for (const w of wanted) {
    w.specSection = w.specSection.slice(0, 40);
    w.title = w.title.slice(0, 160);
    if (!w.title) throw invalid('Enter what each submittal is.');
  }
  let subId = null;
  let fromName = line(input?.fromName, 120);
  if (input?.subId) {
    if (typeof input.subId !== 'string' || !UUID.test(input.subId)) throw invalid('Choose the subcontractor again.');
    const sub = (await tx.query('SELECT id, name FROM subs WHERE id = $1', [input.subId])).rows[0];
    if (!sub) throw invalid('Choose the subcontractor again.');
    subId = sub.id;
    fromName = sub.name;
  }
  const requirements = block(input?.requirements, 6000);
  const dueOn = day(input?.dueOn);
  // Lock the job's row so two lists added at once number one after the other.
  await tx.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
  let next = (await tx.query('SELECT coalesce(max(number), 0)::int AS n FROM submittals WHERE project_id = $1', [projectId])).rows[0].n;
  const ids = [];
  for (const w of wanted) {
    next += 1;
    try {
      ids.push((await tx.query(
        `INSERT INTO submittals (company_id, project_id, number, spec_section, title, requirements, sub_id, from_name, due_on, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [ctx.companyId, projectId, next, w.specSection, w.title, requirements, subId, fromName, dueOn, ctx.userId],
      )).rows[0].id);
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, 'submittal_busy', 'Someone added submittals at the same time. Try again.');
      throw err;
    }
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'submittal.created', target: `${job.name}: ${wanted.length}${fromName ? ` for ${fromName}` : ''}` });
  return (await listSubmittals(tx, projectId)).filter((s) => ids.includes(s.id));
}

/** Changes the item's details (not its packages or decisions). */
export async function updateSubmittal(tx, ctx, id, input) {
  const s = await needSubmittal(tx, id);
  const title = input?.title === undefined ? s.title : line(input.title, 160);
  if (!title) throw invalid('Enter what the submittal is.');
  await tx.query(
    'UPDATE submittals SET title = $2, spec_section = $3, requirements = $4, due_on = $5 WHERE id = $1',
    [id, title, input?.specSection === undefined ? s.specSection : line(input.specSection, 40), input?.requirements === undefined ? s.requirements : block(input.requirements, 6000), input?.dueOn === undefined ? s.dueOn : day(input.dueOn)],
  );
  return shown(await needSubmittal(tx, id));
}

/** Deletes a submittal and its revisions. @returns the storage keys of its packages, for the route to remove */
export async function deleteSubmittal(tx, ctx, id) {
  const s = await needSubmittal(tx, id);
  await tx.query('DELETE FROM submittals WHERE id = $1', [id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'submittal.deleted', target: `${s.jobName}: ${s.label} ${s.title}` });
  return s.revisions.map((r) => r.storageKey);
}

// Records a package as the next revision and stores it. Runs in the caller's transaction (the company's own, or the
// system's for a sub). Security review, 2026-12-10: the submittal row is locked first, so uploads arriving together
// take turns (each gets its own revision number and the sub's daily count sees the others), and the file is stored
// only after its row is written, so a refused upload leaves no file behind.
async function lockSubmittal(tx, id) {
  await tx.query('SELECT 1 FROM submittals WHERE id = $1 FOR UPDATE', [id]);
}
async function saveRevision(tx, s, { fileName, bytes, notes, by }, store) {
  const name = checkPackage(fileName, bytes);
  await lockSubmittal(tx, s.id);
  const rev = (await tx.query('SELECT coalesce(max(rev), -1)::int + 1 AS n FROM submittal_revisions WHERE submittal_id = $1', [s.id])).rows[0].n;
  if (rev > 99) throw invalid('This submittal has too many revisions.');
  const key = `submittals/${s.companyId}/${s.id}/${rev}-${randomToken().slice(0, 12)}.pdf`;
  await tx.query(
    `INSERT INTO submittal_revisions (company_id, submittal_id, rev, file_name, size_bytes, storage_key, notes, submitted_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [s.companyId, s.id, rev, name, bytes.length, key, block(notes, 2000), by],
  );
  // A failure here undoes the row with the transaction; one after it (a commit that fails) is the only way a file is
  // left without a row, and such a file is never reachable.
  await store.put(key, bytes, 'application/pdf');
  // A new package sets aside any review link sent for the old one.
  await tx.query("UPDATE submittals SET status = 'submitted', reviewer_token_hash = NULL, reviewer_expires_at = NULL WHERE id = $1", [s.id]);
  return rev;
}

/** The company uploads a package (for the sub, or its own). */
export async function addRevision(tx, ctx, id, file, store) {
  const s = await needSubmittal(tx, id);
  const rev = await saveRevision(tx, s, { ...file, by: 'us' }, store);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'submittal.uploaded', target: `${s.jobName}: ${s.label} Rev ${rev}` });
  return shown(await needSubmittal(tx, id));
}

async function revisionBytes(s, rev, store) {
  const r = rev === undefined ? s.revisions[0] : s.revisions.find((x) => x.rev === rev);
  if (!r) throw new HttpError(404, 'revision_not_found');
  const bytes = await store.get(r.storageKey);
  if (!bytes) throw new HttpError(404, 'revision_not_found');
  return { r, bytes };
}

/** A revision's PDF, for the company. */
export async function revisionFile(tx, id, rev, store) {
  const s = await needSubmittal(tx, id);
  const { r, bytes } = await revisionBytes(s, rev, store);
  return { fileName: r.fileName, mime: 'application/pdf', bytes };
}

/** The latest revision's PDF and what it must meet, for the reader's check (run by the route under the daily cap). */
export async function forCheck(tx, id, store) {
  const s = await needSubmittal(tx, id);
  const { r, bytes } = await revisionBytes(s, undefined, store);
  return { revisionId: r.id, bytes, title: s.title, specSection: s.specSection, requirements: s.requirements };
}

export async function saveCheck(tx, revisionId, check) {
  await tx.query('UPDATE submittal_revisions SET ai_check = $2, ai_checked_at = now() WHERE id = $1', [revisionId, JSON.stringify(check)]);
}

/**
 * The company's decision on the latest revision (its own, or the reviewer's accepted, perhaps changed). The sub
 * may now read it. @returns the submittal, for the route's e-mail to the sub
 */
export async function decide(tx, ctx, id, input, byName) {
  const s = await needSubmittal(tx, id);
  const latest = s.revisions[0];
  if (!latest) throw new HttpError(409, 'no_revision', 'There is no package to decide on yet.');
  if (!DECISIONS.includes(input?.decision)) throw invalid('Choose a decision.');
  const notes = block(input?.notes, 4000);
  if (['revise_resubmit', 'rejected'].includes(input.decision) && !notes) throw invalid('Say what needs to change.');
  await tx.query('UPDATE submittal_revisions SET decision = $2, decision_notes = $3, decided_by = $4, decided_at = now() WHERE id = $1', [latest.id, input.decision, notes, line(byName, 120)]);
  await tx.query('UPDATE submittals SET status = $2, reviewer_token_hash = NULL, reviewer_expires_at = NULL WHERE id = $1', [id, input.decision]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'submittal.decided', target: `${s.jobName}: ${s.label} Rev ${latest.rev} ${input.decision}` });
  return shown(await needSubmittal(tx, id));
}

/** Sends the latest revision to the architect or engineer on a new private link. @returns the submittal and the secret */
export async function sendToReviewer(tx, ctx, id, input) {
  const s = await needSubmittal(tx, id);
  if (!s.revisions.length) throw new HttpError(409, 'no_revision', 'There is no package to send yet.');
  const email = line(input?.email, 254).toLowerCase();
  if (!EMAIL.test(email)) throw invalid("Enter the reviewer's e-mail address.");
  const token = randomToken();
  await tx.query(
    `UPDATE submittals SET reviewer_name = $2, reviewer_email = $3, reviewer_token_hash = $4, reviewer_expires_at = now() + make_interval(days => $5), status = 'with_reviewer'
      WHERE id = $1`,
    [id, line(input?.name, 120), email, await sha256Hex(token), REVIEWER_LINK_DAYS],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'submittal.sent', target: `${s.jobName}: ${s.label} to ${email}` });
  return { submittal: shown(await needSubmittal(tx, id)), token };
}

/** The sub's e-mail, for telling them of a decision. Runs as the system: a PM may decide without money rights. */
export async function subEmail(db, companyId, subId) {
  if (!subId) return '';
  return withSystem(db, async (tx) => (await tx.query('SELECT email FROM subs WHERE id = $1 AND company_id = $2', [subId, companyId])).rows[0]?.email ?? '');
}

// --- The reviewer's page (no login; one submittal's latest revision) --------------------------------------------------

async function reviewerByToken(tx, token, forUpdate = false) {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw notFound();
  const row = (await tx.query(
    `SELECT s.id, s.company_id, (SELECT u.email FROM users u WHERE u.id = s.created_by) AS creator_email, c.name AS company_name
       FROM submittals s JOIN companies c ON c.id = s.company_id JOIN projects p ON p.id = s.project_id
      -- An archived job closes the reviewer's link too (security review, 2026-12-10).
      WHERE s.reviewer_token_hash = $1 AND s.reviewer_expires_at > now() AND p.archived_at IS NULL${forUpdate ? ' FOR UPDATE OF s' : ''}`,
    [await sha256Hex(token)],
  )).rows[0];
  if (!row) throw notFound();
  return { ...(await needSubmittal(tx, row.id)), creatorEmail: row.creator_email, companyName: row.company_name };
}

/** What the reviewer sees: the item, what it must meet, the package to download, and their review so far. */
export async function reviewerView(db, token) {
  return withSystem(db, async (tx) => {
    const s = await reviewerByToken(tx, token);
    const r = s.revisions[0];
    return {
      companyName: s.companyName, jobName: s.jobName, label: s.label, specSection: s.specSection, title: s.title, requirements: s.requirements,
      fromName: s.fromName, reviewerName: s.reviewerName, rev: r.rev, fileName: r.fileName, sizeBytes: r.sizeBytes, notes: r.notes,
      decision: r.reviewerDecision, decisionNotes: r.reviewerNotes, decisions: DECISION_WORDS,
    };
  });
}

export async function reviewerFile(db, token, store) {
  return withSystem(db, async (tx) => {
    const s = await reviewerByToken(tx, token);
    const { r, bytes } = await revisionBytes(s, undefined, store);
    return { fileName: r.fileName, mime: 'application/pdf', bytes };
  });
}

/** The reviewer's decision and notes; it waits for the company to accept it. */
export async function reviewerDecide(db, token, input) {
  return withSystem(db, async (tx) => {
    const s = await reviewerByToken(tx, token, true);
    if (!DECISIONS.includes(input?.decision)) throw invalid('Choose a decision.');
    const notes = block(input?.notes, 4000);
    if (['revise_resubmit', 'rejected'].includes(input.decision) && !notes) throw invalid('Say what needs to change.');
    const r = s.revisions[0];
    await tx.query('UPDATE submittal_revisions SET reviewer_decision = $2, reviewer_notes = $3, reviewer_by = $4, reviewer_at = now() WHERE id = $1', [r.id, input.decision, notes, s.reviewerName || s.reviewerEmail]);
    await tx.query("UPDATE submittals SET status = 'reviewed' WHERE id = $1", [s.id]);
    // One e-mail per revision in 15 minutes, however often the reviewer changes the decision (audit.firstInWhile).
    const fresh = await firstInWhile(tx, { companyId: s.companyId, action: 'submittal.reviewed', target: `${s.jobName}: ${s.label} Rev ${r.rev}` });
    await recordAudit(tx, { companyId: s.companyId, actorUserId: null, action: 'submittal.reviewed', target: `${s.jobName}: ${s.label} Rev ${r.rev}` });
    return { companyId: s.companyId, projectId: s.projectId, label: s.label, title: s.title, jobName: s.jobName, creatorEmail: fresh ? s.creatorEmail : null, decision: DECISION_WORDS[input.decision] };
  });
}

// --- The sub's job page (their link, rfi_links) --------------------------------------------------------------------------

/** The sub's submittals on the job: what is asked, their revisions, and the company's decisions (only once made). */
export async function subList(db, token) {
  return withSystem(db, async (tx) => {
    const l = await linkByToken(tx, token);
    const items = (await listSubmittals(tx, l.project_id)).filter((s) => s.subId === l.sub_id);
    return items.map((s) => ({
      id: s.id, label: s.label, specSection: s.specSection, title: s.title, requirements: s.requirements, dueOn: s.dueOn,
      // The sub sees where it stands in their words: a decision once made, otherwise whether the company has their package.
      status: DECISIONS.includes(s.status) ? s.status : s.revisions.length ? 'in_review' : 'requested',
      revisions: s.revisions.map((r) => ({ rev: r.rev, fileName: r.fileName, submittedAt: r.submittedAt, decision: r.decision, decisionNotes: r.decision ? r.decisionNotes : '' })),
    }));
  });
}

/** The sub uploads a package for one of their submittals. @returns what the route needs to tell the company */
export async function subUpload(db, token, id, file, store) {
  if (typeof id !== 'string' || !UUID.test(id)) throw notFound();
  return withSystem(db, async (tx) => {
    const l = await linkByToken(tx, token);
    const s = await needSubmittal(tx, id);
    if (s.projectId !== l.project_id || s.subId !== l.sub_id) throw notFound();
    if (['approved', 'approved_as_noted'].includes(s.status)) throw new HttpError(409, 'submittal_approved', 'This submittal is already approved.');
    // The sub's other submittals on the job are locked too, so parallel uploads to different items take turns at the
    // daily count instead of all passing it at once.
    await tx.query('SELECT 1 FROM submittals WHERE project_id = $1 AND sub_id = $2 ORDER BY id FOR UPDATE', [l.project_id, l.sub_id]);
    const today = (await tx.query(
      `SELECT count(*)::int AS n FROM submittal_revisions r JOIN submittals s ON s.id = r.submittal_id
        WHERE s.project_id = $1 AND s.sub_id = $2 AND r.submitted_by = 'sub' AND r.submitted_at > now() - interval '1 day'`,
      [l.project_id, l.sub_id],
    )).rows[0].n;
    if (today >= SUB_DAILY_UPLOADS) throw new HttpError(429, 'too_many_uploads', 'That is the most packages for one day. Send the rest tomorrow.');
    const rev = await saveRevision(tx, s, { ...file, by: 'sub' }, store);
    await recordAudit(tx, { companyId: l.company_id, actorUserId: null, action: 'submittal.uploaded', target: `${l.job_name}: ${s.label} Rev ${rev} · ${l.sub_name}` });
    return { companyId: l.company_id, projectId: l.project_id, label: s.label, title: s.title, rev, jobName: l.job_name, subName: l.sub_name, creatorEmail: l.creator_email };
  });
}

/** One of the sub's own revisions, for them to download again. */
export async function subFile(db, token, id, rev, store) {
  if (typeof id !== 'string' || !UUID.test(id)) throw notFound();
  return withSystem(db, async (tx) => {
    const l = await linkByToken(tx, token);
    const s = await needSubmittal(tx, id);
    if (s.projectId !== l.project_id || s.subId !== l.sub_id) throw notFound();
    const { r, bytes } = await revisionBytes(s, rev, store);
    return { fileName: r.fileName, mime: 'application/pdf', bytes };
  });
}
