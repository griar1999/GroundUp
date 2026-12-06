// src/services/mail.js
// E-mail inside Metivo: the conversations of a job, a coordinator or a client,
// read from and sent with the signed-in person's own Gmail (the personal
// "gmail" connection, see src/services/connections.js). Serves
// /api/{projects,coordinators,clients}/:id/mail in src/app.js; shown on the
// E-mail tab of those screens (mailCard in public/app.js).
// Reads: connections (the caller's own Gmail tokens), projects, coordinators,
// clients, client_contacts. Writes: audit_log (one line per message sent).
// Nothing from a mailbox is stored: conversations are read from Gmail when
// they are opened.
//
// Privacy and security rules:
//   * A mailbox is personal. Each person reads and sends only with their own
//     connected Gmail; nobody reaches a colleague's mailbox through Metivo.
//   * Only what belongs to the screen is asked for: a profile's conversations
//     are those to or from the addresses on that profile; a job's are those
//     whose subject names the job. A conversation is opened or answered only
//     after checking it belongs there, so these routes cannot be used to
//     browse the rest of the mailbox.
//   * Message text is passed on as plain text only, never HTML.
//   * Only people who run jobs (projects.edit) reach these routes.
//   * Sending: recipients must be plain addresses, the subject is one line,
//     and every send is written to the audit log (who, subject, how many
//     recipients; not the text).

import { HttpError } from '../errors.js';
import { withSystem, withTenant } from '../db/tenant.js';
import { recordAudit } from './audit.js';

const MAX_THREADS = 20;
const MAX_RECIPIENTS = 10;
// What an address may look like before it goes into a Gmail search or a header: no spaces,
// quotes, brackets or search operators, so a stored or typed address can never widen a search
// or add a header.
const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,24}$/;
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;

const invalid = (message) => new HttpError(400, 'invalid_mail', message);
const lower = (text) => String(text ?? '').toLowerCase();

/** "Eddie Sample <eddie@example.com>" -> "Eddie Sample"; a bare address stays as it is. */
const fromName = (header) => {
  const text = String(header ?? '').trim();
  const named = text.match(/^"?([^"<]*?)"?\s*<[^>]*>$/);
  return (named?.[1] || text.replace(/[<>]/g, '')).trim().slice(0, 120);
};
/** Every address in a From/To/Cc header, lower case. */
const addressesIn = (header) => (String(header ?? '').match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g) ?? []).map(lower);
const plainAddresses = (list) => [...new Set((list ?? []).map((a) => lower(a).trim()).filter((a) => ADDRESS.test(a)))];

/**
 * What a screen's mail is: `addresses` (a profile) or `jobName` (a job), the
 * `jobs` a subject can be tied to, and `to`, who a new message goes to first.
 * Looked up under row-level security, so another company's id is "not found".
 */
async function scopeOf(db, ctx, kind, id) {
  return withTenant(db, ctx, async (tx) => {
    // The Mail section: the person's whole own mailbox, tied to any open job by its subject.
    if (kind === 'mailbox') return { all: true, to: [], jobs: (await tx.query('SELECT id, name FROM projects WHERE archived_at IS NULL')).rows };
    if (kind === 'coordinator') {
      const who = (await tx.query('SELECT email FROM coordinators WHERE id = $1', [id])).rows[0];
      if (!who) throw new HttpError(404, 'coordinator_not_found');
      const addresses = plainAddresses([who.email]);
      return { addresses, to: addresses.slice(0, 1), jobs: (await tx.query('SELECT id, name FROM projects WHERE coordinator_id = $1', [id])).rows };
    }
    if (kind === 'client') {
      const client = (await tx.query('SELECT email, billing_email FROM clients WHERE id = $1', [id])).rows[0];
      if (!client) throw new HttpError(404, 'client_not_found');
      const contacts = (await tx.query('SELECT email FROM client_contacts WHERE client_id = $1 ORDER BY created_at', [id])).rows;
      const addresses = plainAddresses([client.email, client.billing_email, ...contacts.map((k) => k.email)]).slice(0, MAX_RECIPIENTS);
      return { addresses, to: addresses.slice(0, 1), jobs: (await tx.query('SELECT id, name FROM projects WHERE client_id = $1', [id])).rows };
    }
    const job = (await tx.query(
      `SELECT p.id, p.name, p.client_email AS "clientEmail", (SELECT k.email FROM coordinators k WHERE k.id = p.coordinator_id) AS "coordinatorEmail" FROM projects p WHERE p.id = $1`,
      [id],
    )).rows[0];
    if (!job) throw new HttpError(404, 'project_not_found');
    // A new message from a job goes to its coordinator first, else its client.
    return { jobName: job.name, to: plainAddresses([job.coordinatorEmail || job.clientEmail]), jobs: [{ id: job.id, name: job.name }] };
  });
}

/** The Gmail search for a screen, or null when there is nothing to search by. */
function searchFor(scope) {
  if (scope.addresses) {
    if (scope.addresses.length === 0) return null;
    // Braces mean "any of" in Gmail's search.
    return `{${scope.addresses.flatMap((a) => [`from:${a}`, `to:${a}`, `cc:${a}`]).join(' ')}}`;
  }
  // Only letters, digits, spaces and a few marks of the job's name go into the search.
  const name = scope.jobName.replace(/[^\p{L}\p{N} .#&'-]/gu, ' ').replace(/\s+/g, ' ').trim();
  return name.length >= 3 ? `subject:"${name.replace(/'/g, ' ')}"` : null;
}

/** Whether a conversation (its messages) belongs to this screen. */
function belongs(scope, messages) {
  if (messages.length === 0) return false;
  if (scope.all) return true;
  if (scope.addresses) return messages.some((m) => [m.from, m.to, m.cc].flatMap(addressesIn).some((a) => scope.addresses.includes(a)));
  return messages.some((m) => lower(m.subject).includes(lower(scope.jobName)));
}

/**
 * This person's Gmail, ready to use, or null when they have not connected it.
 * The system path has no row-level security, so the company and the person
 * are named in the query.
 */
export async function mailbox({ db, connectors }, ctx) {
  const app = connectors.app('gmail');
  if (!app) return null;
  const row = (await withSystem(db, (sys) => sys.query(
    `SELECT token_cipher FROM connections WHERE company_id = $1 AND provider = 'gmail' AND user_id = $2 AND token_cipher IS NOT NULL`,
    [ctx.companyId, ctx.userId],
  ))).rows[0];
  if (!row) return null;
  try {
    return { app, tokens: await app.refresh(await connectors.open(row.token_cipher)) };
  } catch (err) {
    // Google no longer accepts the stored sign-in: the person connects again.
    if (err instanceof HttpError && err.code === 'connection_failed') return null;
    throw err;
  }
}

/** Ties a subject to one of the screen's jobs; longest names first so "UPS 66260" is not taken for "UPS 6626". */
function jobIn(scope, subject) {
  const job = [...scope.jobs].sort((a, b) => b.name.length - a.name.length).find((j) => j.name.length >= 3 && lower(subject).includes(lower(j.name)));
  return { projectId: job?.id ?? null, jobName: job?.name ?? null };
}

/**
 * The newest conversations of a job ('project'), 'coordinator' or 'client'.
 * @returns {{ connected: boolean, to: string[], threads: Array }} connected is
 *   false when this person has not connected Gmail (or must connect again).
 */
export async function listMail(deps, ctx, kind, id) {
  const scope = await scopeOf(deps.db, ctx, kind, id);
  const box = await mailbox(deps, ctx);
  if (!box) return { connected: false, to: scope.to, threads: [] };
  const q = searchFor(scope);
  if (!q) return { connected: true, to: scope.to, threads: [] };
  let found;
  try {
    found = await box.app.threads(box.tokens, q, MAX_THREADS);
  } catch (err) {
    if (err instanceof HttpError && err.code === 'connection_failed') return { connected: false, to: scope.to, threads: [] };
    throw err;
  }
  const threads = found.map((t) => {
    const subject = String(t.subject ?? '').slice(0, 300);
    return { id: t.id, subject, from: fromName(t.from), sent: t.sent, on: t.on, count: t.count, ...jobIn(scope, subject) };
  });
  return { connected: true, to: scope.to, threads };
}

/** One conversation of that screen, oldest message first; 404 when it is not one of its conversations. */
export async function readMail(deps, ctx, kind, id, threadId) {
  if (!THREAD_ID.test(String(threadId ?? ''))) throw new HttpError(404, 'mail_not_found');
  const scope = await scopeOf(deps.db, ctx, kind, id);
  const box = await mailbox(deps, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Gmail is not connected.');
  const messages = await box.app.thread(box.tokens, threadId);
  if (!messages || !belongs(scope, messages)) throw new HttpError(404, 'mail_not_found');
  const last = messages[messages.length - 1];
  // A reply goes to whoever wrote last; when that was this mailbox, to whoever it wrote to.
  const replyTo = plainAddresses(addressesIn(last.sent ? last.to : last.from)).slice(0, MAX_RECIPIENTS);
  return {
    id: threadId,
    subject: String(messages[0].subject ?? '').slice(0, 300),
    hasAttachment: messages.some((m) => m.attachments.length > 0),
    replyTo,
    messages: messages.map((m) => ({ id: m.id, from: fromName(m.from), sent: m.sent, at: m.at, text: m.text, attachments: m.attachments })),
  };
}

/**
 * Sends a message from this person's Gmail: a new one, or with threadId an
 * answer inside that conversation of this screen.
 * @param input { to: string[]|string, cc?: string[]|string, subject, text, threadId? }
 */
export async function sendMail(deps, ctx, kind, id, input) {
  const list = (value) => plainAddresses(Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/));
  const raw = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/)).filter((a) => String(a).trim());
  const to = list(input.to);
  const cc = list(input.cc);
  // Anything typed that is not a plain address is refused, not silently dropped.
  if (to.length !== new Set(raw(input.to).map(lower)).size || cc.length !== new Set(raw(input.cc).map(lower)).size) throw invalid('Check the e-mail addresses.');
  if (to.length === 0) throw invalid('Add who the e-mail goes to.');
  if (to.length + cc.length > MAX_RECIPIENTS) throw invalid(`An e-mail can go to at most ${MAX_RECIPIENTS} addresses.`);
  // One line: a line break in a subject could otherwise start a new header.
  const subject = String(input.subject ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!subject) throw invalid('Add a subject.');
  if (subject.length > 250) throw invalid('The subject can be up to 250 characters.');
  const text = typeof input.text === 'string' ? input.text.replace(/\r\n/g, '\n').trim() : '';
  if (!text) throw invalid('Write a message.');
  if (text.length > 20000) throw invalid('The message can be up to 20,000 characters.');

  const scope = await scopeOf(deps.db, ctx, kind, id);
  const box = await mailbox(deps, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Gmail is not connected.');
  let reply = {};
  if (input.threadId !== undefined && input.threadId !== null && input.threadId !== '') {
    if (!THREAD_ID.test(String(input.threadId))) throw new HttpError(404, 'mail_not_found');
    const messages = await box.app.thread(box.tokens, input.threadId);
    if (!messages || !belongs(scope, messages)) throw new HttpError(404, 'mail_not_found');
    const last = messages[messages.length - 1];
    // Gmail's own ids of the message being answered; kept to one line each.
    const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 2000);
    reply = { threadId: String(input.threadId), inReplyTo: oneLine(last.messageId), references: oneLine(last.references) };
  }
  const sent = await box.app.send(box.tokens, { to, cc, subject, text, ...reply });
  await withTenant(deps.db, ctx, (tx) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'mail.sent', target: subject.slice(0, 200), detail: { recipients: to.length + cc.length, reply: Boolean(reply.threadId) } }));
  return { threadId: sent.threadId };
}
