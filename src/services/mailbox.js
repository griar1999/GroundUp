// src/services/mailbox.js
// The Mail section: a person's own Gmail mailbox as a list inside Metivo.
// Keeps an index of conversations (mail_threads, 0040) in step with Gmail,
// answers the list by folder, counts unread mail, searches, opens a
// conversation (which marks it read) and changes its flags. Serves /api/mail
// in src/app.js; shown by mailScreen in public/app.js. Reading and sending
// themselves are in src/services/mail.js; Gmail's calls are the `gmail`
// connector in src/services/connections.js.
// Reads/writes: mail_threads, mail_sync (the caller's own rows only, through
// row-level security). Reads: projects (to file mail under a job by its name or
// store number, src/services/mailjobs.js), connections (the caller's own Gmail tokens, via mail.js),
// invoices (the ones a row names, for its chip; src/services/mailhints.js
// works out each row's badge, date tile and invoice from its words).
// assistInput gathers what the e-mail writing helper (POST /api/mail/assist) needs: the
// conversation being answered, and the company's and sender's names.
//
// Rules:
//   * A mailbox is personal: every query here runs as the signed-in person,
//     and row-level security shows them only their own rows.
//   * The index holds headers, Gmail's preview line and flags. Message text is
//     never stored. It is read (readBodies, a few conversations a sync) only to
//     find the job, and the files that came with a conversation filed under a
//     job are saved into that job's Files (owner, 2026-12-16), where the job's
//     own rules decide who sees them (Invoices needs money access) and they are
//     copied to Dropbox like any job file. Mail stays personal; a saved file is
//     the job's.
//   * Gmail is the source of truth. A sync is done in small pieces (BUDGET
//     conversations a call) because a request may only make a limited number
//     of calls to Gmail; the screen asks again while there is more.
//   * Nothing is deleted for good: "delete" moves a conversation to Trash.

import { HttpError } from '../errors.js';
import { withSystem, withTenant } from '../db/tenant.js';
import { mailbox, readMail } from './mail.js';
import { hintsFor, invoiceNumbers } from './mailhints.js';
import { jobFor, jobInText, ownText, mailFiles } from './mailjobs.js';
import { addFile } from './files.js';

// The company's open jobs, for filing mail (src/services/mailjobs.js reads their names and job numbers).
const JOBS_SQL = 'SELECT id, name, job_number AS "jobNumber" FROM projects WHERE archived_at IS NULL';

// Conversations read from Gmail per call (each is one request to Gmail).
const BUDGET = 30;
const PAGE = 50;
// How far back the first read of a mailbox goes.
const BACKFILL = 'newer_than:1y';
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The list's folders: what a conversation's Gmail labels must hold. */
const FOLDERS = {
  inbox: `'INBOX' = ANY(labels) AND NOT 'TRASH' = ANY(labels)`,
  // Every unread conversation, archived ones included, but not trash or spam.
  unread: `unread AND NOT 'TRASH' = ANY(labels) AND NOT 'SPAM' = ANY(labels)`,
  starred: `starred AND NOT 'TRASH' = ANY(labels)`,
  sent: `'SENT' = ANY(labels) AND NOT 'TRASH' = ANY(labels)`,
  drafts: `'DRAFT' = ANY(labels) AND NOT 'TRASH' = ANY(labels)`,
  all: `NOT 'TRASH' = ANY(labels) AND NOT 'SPAM' = ANY(labels)`,
  trash: `'TRASH' = ANY(labels)`,
};

const ROW = `t.gmail_thread_id AS id, t.subject, t.snippet, t.senders, t.last_at AS at, t.message_count AS count, t.unread, t.starred,
  t.has_attachment AS "hasAttachment", t.labels, t.project_id AS "projectId", (SELECT p.name FROM projects p WHERE p.id = t.project_id) AS "jobName"`;

/** Writes one conversation into the index (or takes it out when Gmail no longer has it). */
async function store(tx, ctx, jobs, id, meta) {
  if (!meta || !meta.lastAt) {
    await tx.query('DELETE FROM mail_threads WHERE gmail_thread_id = $1', [id]);
    return;
  }
  // Filed under the job its subject or preview line names: the job's name, or its store number (src/services/mailjobs.js).
  const subject = String(meta.subject ?? '').slice(0, 300);
  const job = jobFor(jobs, { subject, snippet: meta.snippet, addresses: meta.addresses });
  await tx.query(
    `INSERT INTO mail_threads (company_id, user_id, gmail_thread_id, subject, snippet, senders, addresses, last_at, message_count, unread, starred, labels, project_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (company_id, user_id, gmail_thread_id) DO UPDATE SET
       subject = EXCLUDED.subject, snippet = EXCLUDED.snippet, senders = EXCLUDED.senders, addresses = EXCLUDED.addresses, last_at = EXCLUDED.last_at,
       message_count = EXCLUDED.message_count, unread = EXCLUDED.unread, starred = EXCLUDED.starred, labels = EXCLUDED.labels,
       -- A job chosen by the person stays; otherwise the subject decides.
       project_id = CASE WHEN mail_threads.filed THEN mail_threads.project_id ELSE EXCLUDED.project_id END,
       updated_at = now()`,
    [ctx.companyId, ctx.userId, id, subject, String(meta.snippet ?? '').slice(0, 300), String(meta.senders ?? '').slice(0, 300), meta.addresses ?? [], meta.lastAt, meta.count ?? 1, Boolean(meta.unread), Boolean(meta.starred), meta.labels ?? [], job?.id ?? null],
  );
}

/** Files the newest unfiled conversations that now match a job; a person's own choice (filed) is left alone. */
async function refile(tx, jobs) {
  if (jobs.length === 0) return 0;
  const open = (await tx.query('SELECT gmail_thread_id AS id, subject, snippet, addresses FROM mail_threads WHERE NOT filed AND project_id IS NULL ORDER BY last_at DESC LIMIT 400')).rows;
  let filed = 0;
  for (const t of open) {
    const job = jobFor(jobs, t);
    if (!job) continue;
    await tx.query('UPDATE mail_threads SET project_id = $2 WHERE gmail_thread_id = $1 AND NOT filed AND project_id IS NULL', [t.id, job.id]);
    filed += 1;
  }
  return filed;
}

// Conversations read in full per sync, and files saved per sync: each is one request to Gmail, on top of BUDGET.
const DEEP = 10;
const SAVES = 6;
// How far back mail is read in full on its own (from the mailbox's newest mail); a conversation a person files under a
// job is read whatever its age.
const DEEP_DAYS = 90;

/** The company's labels for files saved from mail: Invoices (by name), Site photos and Other (by their old folders). */
async function mailLabels(tx) {
  const rows = (await tx.query(`SELECT id, name, legacy_folder AS "legacyFolder" FROM file_labels ORDER BY sort_order`)).rows;
  const other = rows.find((l) => l.legacyFolder === 'other') ?? null;
  return {
    invoice: rows.find((l) => /^invoices?$/i.test(l.name.trim())) ?? other,
    photo: rows.find((l) => l.legacyFolder === 'photos') ?? other,
    other,
  };
}

/**
 * Reads a few conversations in full (newest first; new ones, ones changed since, ones just filed by a person):
 *   * not filed and no job yet: looks for the job in what the senders wrote (src/services/mailjobs.js jobInText);
 *   * under a job: saves the files that came with it into the job's Files, once each (files.mail_ref, 0071).
 * A file this person may not add (a crew member and an invoice) or that is not a job file type is skipped. One
 * conversation going wrong does not stop the rest; it is tried again next time.
 * @returns {{ saved: number, pending: boolean }} pending: more conversations are waiting to be read (the screen
 *   then calls again straight away, so a backlog is read in minutes, not one piece a minute).
 */
async function readBodies(deps, ctx, box, jobs) {
  const tenant = (fn) => withTenant(deps.db, ctx, fn);
  const due = (await tenant((tx) => tx.query(
    `SELECT gmail_thread_id AS id, subject, addresses, project_id AS "projectId", filed FROM mail_threads
      WHERE (body_checked_at IS NULL OR updated_at > body_checked_at)
        AND (last_at > (SELECT max(last_at) FROM mail_threads) - make_interval(days => $1) OR filed)
        AND NOT 'TRASH' = ANY(labels) AND NOT 'SPAM' = ANY(labels)
      ORDER BY last_at DESC LIMIT $2`,
    [DEEP_DAYS, DEEP],
  ))).rows;
  let saves = SAVES;
  let saved = 0;
  let stopped = false;
  for (const t of due) {
    try {
      const messages = (await box.app.thread(box.tokens, t.id)) ?? [];
      let projectId = t.projectId;
      if (!projectId && !t.filed && jobs.length > 0) {
        const text = messages.filter((m) => !m.draft).map((m) => ownText(m.text)).join('\n');
        projectId = jobInText(jobs, text, t.addresses ?? [])?.id ?? null;
      }
      let done = true;
      if (projectId && deps.files) {
        const wanted = mailFiles(messages, t.subject);
        const have = wanted.length === 0 ? new Set() : new Set((await tenant((tx) => tx.query('SELECT mail_ref FROM files WHERE mail_ref = ANY($1)', [wanted.map((w) => w.ref)]))).rows.map((r) => r.mail_ref));
        // The same file sent again later in the conversation (a reply or forward carrying it) is one file: a file of
        // the same name and size already in the job is not saved twice (owner saw duplicates, 2026-12-17).
        const kept = wanted.length === 0 ? new Set() : new Set((await tenant((tx) => tx.query('SELECT file_name, size_bytes FROM files WHERE project_id = $1', [projectId]))).rows.map((r) => `${r.file_name}|${Number(r.size_bytes)}`));
        for (const w of wanted.filter((x) => !have.has(x.ref))) {
          const same = `${w.file.name}|${Number(w.file.size)}`;
          if (kept.has(same)) continue;
          if (saves === 0) { done = false; break; }
          saves -= 1;
          const bytes = await box.app.attachment(box.tokens, w.message.id, w.file.attachmentId);
          if (!bytes) continue;
          const ok = await tenant(async (tx) => {
            const label = (await mailLabels(tx))[w.kind];
            if (!label) return false;
            await addFile(tx, ctx, { kind: 'job', id: projectId }, { labelIds: [label.id], fileName: w.file.name, bytes, mailRef: w.ref }, deps.files);
            return true;
          }).catch(() => false); // not allowed for this person, not a job file after all, or already saved by someone else
          if (ok) { saved += 1; kept.add(same); }
        }
      }
      // Only marked read once all its files are in; a job found here is set unless a person chose meanwhile.
      await tenant((tx) => tx.query(
        `UPDATE mail_threads SET body_checked_at = CASE WHEN $3 THEN now() ELSE body_checked_at END,
                project_id = CASE WHEN filed THEN project_id ELSE COALESCE(project_id, $2) END
          WHERE gmail_thread_id = $1`,
        [t.id, projectId, done],
      ));
      if (!done) { stopped = true; break; }
    } catch {
      // Gmail refused or the conversation is gone: marked read all the same, so one bad conversation cannot keep the
      // catch-up going for ever; it is read again when a new message arrives in it.
      await tenant((tx) => tx.query('UPDATE mail_threads SET body_checked_at = now() WHERE gmail_thread_id = $1', [t.id])).catch(() => {});
    }
  }
  return { saved, pending: stopped || due.length === DEEP };
}

/**
 * Brings the index a step closer to Gmail: first what changed since the last
 * sync, then (until it is done) the next piece of older mail.
 * @returns {{ connected: boolean, more: boolean }} more: call again, there is still mail to read.
 */
export async function syncMailbox(deps, ctx) {
  const box = await mailbox(deps, ctx);
  if (!box) return { connected: false, more: false };
  const { app, tokens } = box;
  const tenant = (fn) => withTenant(deps.db, ctx, fn);
  let state = (await tenant((tx) => tx.query('SELECT history_id, backfill_token, backfill_done, attachment_token, attachment_done FROM mail_sync'))).rows[0];
  const jobs = (await tenant((tx) => tx.query(JOBS_SQL))).rows;
  let left = BUDGET;
  // Mail already in the list that no person filed and no job matched yet is looked at again (a job made after the
  // mail came, or the store-number matching added 2026-12-16). Reads the index only, a few hundred rows.
  await tenant((tx) => refile(tx, jobs));

  // The first sync notes where "now" is before reading anything, so nothing that arrives meanwhile is missed.
  if (!state || !state.history_id) {
    const { historyId } = await app.profile(tokens);
    await tenant((tx) => tx.query(
      `INSERT INTO mail_sync (company_id, user_id, history_id) VALUES ($1, $2, $3)
       ON CONFLICT (company_id, user_id) DO UPDATE SET history_id = EXCLUDED.history_id, backfill_token = NULL, backfill_done = false, attachment_token = NULL, attachment_done = false`,
      [ctx.companyId, ctx.userId, historyId],
    ));
    state = { history_id: historyId, backfill_token: null, backfill_done: false, attachment_token: null, attachment_done: false };
  } else {
    const changed = await app.history(tokens, state.history_id, left);
    if (changed === null) {
      // Gmail no longer keeps changes that far back: read the mailbox afresh next time.
      await tenant((tx) => tx.query('UPDATE mail_sync SET history_id = NULL'));
      return { connected: true, more: true };
    }
    const metas = await Promise.all(changed.ids.map((id) => app.threadMeta(tokens, id)));
    await tenant(async (tx) => {
      for (const [i, id] of changed.ids.entries()) await store(tx, ctx, jobs, id, metas[i]);
      await tx.query('UPDATE mail_sync SET history_id = $1, synced_at = now()', [changed.historyId]);
    });
    left -= changed.ids.length;
    // New mail may carry attachments: one cheap search marks the recent ones.
    if (changed.ids.length > 0) {
      const recent = await app.threadIds(tokens, { q: 'has:attachment newer_than:3d', max: 50 });
      if (recent.ids.length > 0) await tenant((tx) => tx.query('UPDATE mail_threads SET has_attachment = true WHERE gmail_thread_id = ANY($1)', [recent.ids]));
    }
  }

  // Older mail, a piece at a time.
  if (!state.backfill_done && left > 0) {
    const page = await app.threadIds(tokens, { q: BACKFILL, pageToken: state.backfill_token, max: left });
    const metas = await Promise.all(page.ids.map((id) => app.threadMeta(tokens, id)));
    await tenant(async (tx) => {
      for (const [i, id] of page.ids.entries()) await store(tx, ctx, jobs, id, metas[i]);
      await tx.query('UPDATE mail_sync SET backfill_token = $1, backfill_done = $2, synced_at = now()', [page.next, page.next === null]);
    });
    state.backfill_done = page.next === null;
  }
  // Which of those carry attachments (the headers alone do not say): pages of ids, one call each.
  if (!state.attachment_done) {
    const page = await app.threadIds(tokens, { q: `has:attachment ${BACKFILL}`, pageToken: state.attachment_token, max: 100 });
    await tenant(async (tx) => {
      if (page.ids.length > 0) await tx.query('UPDATE mail_threads SET has_attachment = true WHERE gmail_thread_id = ANY($1)', [page.ids]);
      // Only finished once the mail itself is all read, so late pieces are still marked.
      await tx.query('UPDATE mail_sync SET attachment_token = $1, attachment_done = $2', [state.backfill_done ? page.next : null, state.backfill_done && page.next === null]);
    });
    state.attachment_done = state.backfill_done && page.next === null;
  }
  // The full text and files of a few conversations (see readBodies). A problem here never fails the sync.
  const { saved, pending } = await readBodies(deps, ctx, box, jobs).catch(() => ({ saved: 0, pending: false }));
  const more = !state.backfill_done || !state.attachment_done || pending;
  return saved > 0 ? { connected: true, more, saved } : { connected: true, more };
}

/** The person's own signature (typed on their Gmail connection's screen), put at the foot of what they write. */
export async function signature(tx) {
  // Row-level security returns only this person's own Gmail connection.
  const row = (await tx.query(`SELECT settings->>'signature' AS signature FROM connections WHERE provider = 'gmail' AND user_id = app_user_id()`)).rows[0];
  return { signature: row?.signature ?? '' };
}

/** Unread conversations in the Inbox, for the menu's badge. Reads the index only. */
export async function unreadCount(tx) {
  return { unread: (await tx.query(`SELECT count(*)::int AS n FROM mail_threads WHERE unread AND ${FOLDERS.inbox}`)).rows[0].n };
}

/**
 * Adds each row's hints (src/services/mailhints.js): its kind, a date tile and the Tectura invoice it names. The
 * invoices are read under the person's own access, so someone who cannot see money gets no invoice chip.
 */
async function withHints(tx, rows) {
  const numbers = [...new Set(rows.flatMap((r) => invoiceNumbers(`${r.subject ?? ''} ${r.snippet ?? ''}`)))].slice(0, 200);
  const invoices = new Map();
  if (numbers.length > 0) {
    const found = await tx.query(`SELECT id, number, to_char(due_on, 'YYYY-MM-DD') AS "dueOn", token_hash IS NOT NULL AS "linkLive" FROM invoices WHERE number = ANY($1::int[]) AND status = 'sent'`, [numbers]);
    for (const i of found.rows) invoices.set(Number(i.number), i);
  }
  return rows.map((r) => ({ ...r, hints: hintsFor(r, invoices) }));
}

/**
 * One page of a folder, newest first, with the counts the folder chips show.
 * `before` (an ISO time) continues an earlier page. With `q` the search is
 * Gmail's own (the whole mailbox, same words as in Gmail); what it finds is
 * indexed on the way so it shows like any other row.
 */
export async function listMailbox(deps, ctx, { folder = 'inbox', before = null, q = '' } = {}) {
  const where = FOLDERS[folder];
  if (!where) throw new HttpError(400, 'invalid_mail', 'There is no such folder.');
  const tenant = (fn) => withTenant(deps.db, ctx, fn);
  const connected = Boolean(await mailbox(deps, ctx));
  const counts = async (tx) => (await tx.query(`SELECT count(*) FILTER (WHERE unread AND ${FOLDERS.inbox})::int AS inbox, count(*) FILTER (WHERE ${FOLDERS.unread})::int AS unread, count(*) FILTER (WHERE ${FOLDERS.drafts})::int AS drafts FROM mail_threads`)).rows[0];
  const words = String(q ?? '').trim().slice(0, 200);
  if (words && connected) {
    const { app, tokens } = await mailbox(deps, ctx);
    const found = await app.threadIds(tokens, { q: words, max: BUDGET });
    const metas = await Promise.all(found.ids.map((id) => app.threadMeta(tokens, id)));
    return tenant(async (tx) => {
      const jobs = (await tx.query(JOBS_SQL)).rows;
      for (const [i, id] of found.ids.entries()) await store(tx, ctx, jobs, id, metas[i]);
      const { rows } = await tx.query(`SELECT ${ROW} FROM mail_threads t WHERE t.gmail_thread_id = ANY($1) ORDER BY t.last_at DESC`, [found.ids]);
      return { connected, threads: await withHints(tx, rows), more: false, counts: await counts(tx) };
    });
  }
  const at = before && !Number.isNaN(Date.parse(before)) ? new Date(before).toISOString() : null;
  return tenant(async (tx) => {
    const { rows } = await tx.query(`SELECT ${ROW} FROM mail_threads t WHERE ${where} AND ($1::timestamptz IS NULL OR t.last_at < $1) ORDER BY t.last_at DESC LIMIT ${PAGE + 1}`, [at]);
    return { connected, threads: await withHints(tx, rows.slice(0, PAGE)), more: rows.length > PAGE, counts: await counts(tx) };
  });
}

/** Opens a conversation of the person's own mailbox and marks it read, in Gmail and in the index. */
export async function openThread(deps, ctx, threadId) {
  const thread = await readMail(deps, ctx, 'mailbox', null, threadId);
  const box = await mailbox(deps, ctx);
  // Marking read needs the newer permission; a mailbox connected before it still opens the mail.
  await box.app.modify(box.tokens, threadId, { remove: ['UNREAD'] }).catch((err) => { if (!(err instanceof HttpError)) throw err; });
  // `row` is the conversation as the list holds it (flags, labels, job); null when it is not indexed yet.
  const row = await withTenant(deps.db, ctx, async (tx) => {
    await tx.query('UPDATE mail_threads SET unread = false, has_attachment = has_attachment OR $2 WHERE gmail_thread_id = $1', [threadId, thread.hasAttachment]);
    const found = (await tx.query(`SELECT ${ROW} FROM mail_threads t WHERE t.gmail_thread_id = $1`, [threadId])).rows;
    // With the same hints as the list (its job, invoice chip and date tile show under the subject).
    return found.length ? (await withHints(tx, found))[0] : null;
  });
  return { ...thread, row };
}

// What each action does to Gmail's labels, and to the index row meanwhile (the next sync confirms it).
const ACTIONS = {
  read: [{ remove: ['UNREAD'] }, 'unread = false'],
  unread: [{ add: ['UNREAD'] }, 'unread = true'],
  star: [{ add: ['STARRED'] }, 'starred = true'],
  unstar: [{ remove: ['STARRED'] }, 'starred = false'],
  archive: [{ remove: ['INBOX'] }, `labels = array_remove(labels, 'INBOX')`],
  inbox: [{ add: ['INBOX'] }, `labels = array_append(array_remove(labels, 'INBOX'), 'INBOX')`],
  trash: [{ trash: true }, `labels = array_append(array_remove(array_remove(labels, 'INBOX'), 'TRASH'), 'TRASH')`],
  untrash: [{ trash: false }, `labels = array_remove(labels, 'TRASH')`],
};

/**
 * Changes a conversation: read, unread, star, unstar, archive, inbox, trash,
 * untrash, or files it under a job ({ projectId }, null to take it off).
 * Only a conversation in the person's own index can be changed.
 */
export async function changeThread(deps, ctx, threadId, input) {
  if (!THREAD_ID.test(String(threadId ?? ''))) throw new HttpError(404, 'mail_not_found');
  const tenant = (fn) => withTenant(deps.db, ctx, fn);
  if ((await tenant((tx) => tx.query('SELECT 1 FROM mail_threads WHERE gmail_thread_id = $1', [threadId]))).rows.length === 0) throw new HttpError(404, 'mail_not_found');
  if (input.projectId !== undefined) {
    const projectId = input.projectId || null;
    if (projectId && !UUID.test(String(projectId))) throw new HttpError(404, 'project_not_found');
    await tenant(async (tx) => {
      // The job is looked up under row-level security, so only a job of this company can be chosen.
      if (projectId && (await tx.query('SELECT 1 FROM projects WHERE id = $1', [String(projectId)])).rows.length === 0) throw new HttpError(404, 'project_not_found');
      // Filed under a job: read again at the next sync so the files that came with it go into that job's Files.
      await tx.query('UPDATE mail_threads SET project_id = $2, filed = $3, body_checked_at = CASE WHEN $3 THEN NULL ELSE body_checked_at END WHERE gmail_thread_id = $1', [threadId, projectId, projectId !== null]);
    });
  }
  if (input.action !== undefined) {
    const action = ACTIONS[input.action];
    if (!action) throw new HttpError(400, 'invalid_mail', 'There is no such action.');
    const box = await mailbox(deps, ctx);
    if (!box) throw new HttpError(409, 'mail_not_connected', 'Gmail is not connected.');
    await box.app.modify(box.tokens, threadId, action[0]);
    await tenant((tx) => tx.query(`UPDATE mail_threads SET ${action[1]} WHERE gmail_thread_id = $1`, [threadId]));
  }
  return (await tenant((tx) => tx.query(`SELECT ${ROW} FROM mail_threads t WHERE t.gmail_thread_id = $1`, [threadId]))).rows[0];
}

// --- The writing helper's input (owner, 2026-12-17: "add Ai assistant to help compose emails") -----------------------
// POST /api/mail/assist in src/app.js passes this to the AI reader (src/services/receipts.js writeMail) under the daily
// AI cap. Only what the one e-mail needs is gathered: the request, subject, To, the text written so far, and for a
// reply the last few messages of that conversation from the person's own Gmail (their own words, quoted mail cut).
const ASSIST_MODES = ['write', 'improve', 'shorter', 'formal', 'friendly'];

/** Checks the screen's request and adds the conversation, the company's name and the sender's name. */
export async function assistInput(deps, ctx, body) {
  const mode = ASSIST_MODES.includes(body?.mode) ? body.mode : null;
  if (!mode) throw new HttpError(400, 'invalid_mail', 'Choose what the helper should do.');
  const text = (value, max) => String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
  const instruction = text(body.instruction, 1000);
  const draft = ownText(text(body.draft, 12000)).trim();
  if (mode === 'write' && !instruction && !body.threadId && !text(body.subject, 250)) throw new HttpError(400, 'invalid_mail', 'Say what the e-mail should be about.');
  if (mode !== 'write' && !draft) throw new HttpError(400, 'invalid_mail', 'Write something first, then the helper can rework it.');
  let conversation = '';
  if (body.threadId) {
    if (!THREAD_ID.test(String(body.threadId))) throw new HttpError(404, 'mail_not_found');
    const box = await mailbox(deps, ctx);
    if (!box) throw new HttpError(409, 'mail_not_connected', 'Gmail is not connected.');
    const messages = ((await box.app.thread(box.tokens, String(body.threadId))) ?? []).filter((m) => !m.draft).slice(-6);
    conversation = messages.map((m) => `${m.sent ? 'Me' : m.from}, ${String(m.at ?? '').slice(0, 10)}:\n${ownText(m.text).trim().slice(0, 2500)}`).join('\n\n').slice(-12000);
  }
  // Names for the greeting and tone only: the company's name and the person's own name (no addresses or ids).
  const names = (await withSystem(deps.db, (tx) => tx.query('SELECT (SELECT name FROM companies WHERE id = $1) AS company, (SELECT full_name FROM users WHERE id = $2) AS sender', [ctx.companyId, ctx.userId]))).rows[0] ?? {};
  return { mode, instruction, draft, conversation, subject: text(body.subject, 250).replace(/\n/g, ' '), to: text(body.to, 600).replace(/\n/g, ' '), company: names.company ?? '', sender: names.sender ?? '' };
}

// --- Address suggestions while typing To, Cc or Bcc (owner, 2026-12-17: "help recall the emails from clients and
// previous emails, show as I am typing like Gmail") -------------------------------------------------------------------
// GET /api/mail/contacts?q= in src/app.js. Matches the typed words against the company's people (clients and their
// billing address, client contacts, client PMs on jobs, project coordinators, subcontractors, team members) and the
// addresses in this person's own mail index (mail_threads.addresses, theirs only through row-level security). Every
// source is read as the signed-in person, so they only get addresses they could already see elsewhere in Tectura.
// Ranked: starts-with before contains, people in Tectura before addresses only seen in mail, then how often mailed.
const CONTACT_SOURCES = [
  ['Client', `SELECT name, email FROM clients WHERE email <> '' AND (name ILIKE $1 OR email ILIKE $1) LIMIT 20`],
  ['Client billing', `SELECT name, billing_email AS email FROM clients WHERE billing_email <> '' AND (name ILIKE $1 OR billing_email ILIKE $1) LIMIT 20`],
  ['Client contact', `SELECT name, email FROM client_contacts WHERE email <> '' AND (name ILIKE $1 OR email ILIKE $1) LIMIT 20`],
  ['Client PM', `SELECT DISTINCT btrim(client_pm) AS name, client_pm_email AS email FROM projects WHERE client_pm_email <> '' AND (client_pm ILIKE $1 OR client_pm_email ILIKE $1) LIMIT 20`],
  ['Coordinator', `SELECT name, email FROM coordinators WHERE email <> '' AND (name ILIKE $1 OR email ILIKE $1) LIMIT 20`],
  ['Subcontractor', `SELECT COALESCE(NULLIF(btrim(contact_name), ''), name) AS name, email FROM subs WHERE email <> '' AND (name ILIKE $1 OR contact_name ILIKE $1 OR email ILIKE $1) LIMIT 20`],
  ['Team', `SELECT u.full_name AS name, u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.status = 'active' AND (u.full_name ILIKE $1 OR u.email ILIKE $1) LIMIT 20`],
];

/** Up to 8 suggestions for the words typed: [{ name, email, from }]. */
export async function contacts(deps, ctx, typed) {
  const q = String(typed ?? '').trim().toLowerCase().slice(0, 100);
  if (!q) return [];
  const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const tenant = (fn) => withTenant(deps.db, ctx, fn);
  // One transaction per source: a source this role may not read fails alone instead of ending the rest.
  const people = await Promise.all(CONTACT_SOURCES.map(([from, sql]) => tenant((tx) => tx.query(sql, [like])).then((r) => r.rows.map((x) => ({ ...x, from })), () => [])));
  const mailed = await tenant((tx) => tx.query(
    `SELECT a AS email, count(*)::int AS n, max(last_at) AS at FROM mail_threads, unnest(addresses) a WHERE a ILIKE $1 GROUP BY a ORDER BY count(*) DESC, max(last_at) DESC LIMIT 30`, [like],
  )).then((r) => r.rows, () => []);
  const seen = new Map(mailed.map((m) => [m.email.toLowerCase(), m.n]));
  const all = new Map();
  const valid = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}$/;
  for (const p of people.flat()) {
    const email = String(p.email ?? '').trim().toLowerCase();
    if (!valid.test(email) || all.has(email)) continue;
    all.set(email, { name: String(p.name ?? '').trim(), email, from: p.from, known: true, n: seen.get(email) ?? 0 });
  }
  for (const m of mailed) {
    const email = m.email.toLowerCase();
    if (valid.test(email) && !all.has(email)) all.set(email, { name: '', email, from: 'Mail', known: false, n: m.n });
  }
  const starts = (c) => c.email.startsWith(q) || c.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q));
  return [...all.values()]
    .sort((a, b) => Number(starts(b)) - Number(starts(a)) || Number(b.known) - Number(a.known) || b.n - a.n || a.email.localeCompare(b.email))
    .slice(0, 8)
    .map(({ name, email, from }) => ({ name, email, from }));
}
