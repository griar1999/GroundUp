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
//   * A message's own formatting (its HTML) is never put into Metivo's pages.
//     It is cleaned (cleanHtml) and served as a page of its own that the
//     screen shows in a frame, under headers (set in src/app.js) that forbid
//     scripts, forms and any loading except the message's own pictures; other
//     pictures from the internet load only when the person asks, because
//     loading them tells the sender the mail was opened.
//   * Files are sent as downloads, except pictures and PDFs, which may open
//     in the browser; a file is never served as a web page.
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

// Files that may open in the browser; anything else is a download.
const INLINE_FILES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'];
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_FILE_BYTES = 30 * 1024 * 1024;

/**
 * Makes a message's HTML safe to show in its frame: no scripts, frames, forms,
 * embedded objects or page-level tags, no on-event attributes, no script
 * links; every link opens in a new tab; a picture carried inside the message
 * ("cid:") points at `fileUrl(cid)`, or is dropped when that returns null.
 * This is the second line of defence: the frame's headers already forbid
 * scripts and loading, whatever the HTML holds.
 */
export function cleanHtml(html, fileUrl = () => null) {
  let out = String(html ?? '').slice(0, 600000);
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/<(script|iframe|object|embed|applet|svg|math|noscript|template|title)\b[\s\S]*?<\/\1\s*>/gi, '');
  out = out.replace(/<\/?(script|iframe|frame|frameset|object|embed|applet|form|input|button|textarea|select|option|meta|link|base|svg|math|html|head|body)\b[^>]*>/gi, '');
  out = out.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/\s+(href|src|action|background|formaction|xlink:href)\s*=\s*("\s*(javascript|vbscript|data:text)[^"]*"|'\s*(javascript|vbscript|data:text)[^']*'|(javascript|vbscript|data:text)[^\s>]*)/gi, '');
  out = out.replace(/\s+target\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/<a\b/gi, '<a target="_blank" rel="noopener noreferrer"');
  out = out.replace(/\ssrc\s*=\s*(["'])cid:([^"']+)\1/gi, (all, quote, cid) => { const url = fileUrl(cid); return url ? ` src="${url}"` : ''; });
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{font:14.5px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#0b1f44;margin:0;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}blockquote{margin:8px 0;padding-left:8px;border-left:3px solid #cfd6e2;color:#5b6679}</style></head><body>${out}</body></html>`;
}

// What a person may put into a signature or a message they write: ordinary formatting only.
const SAFE_TAGS = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'br', 'p', 'div', 'span', 'font', 'ul', 'ol', 'li', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'hr', 'img', 'small', 'big', 'sub', 'sup', 'pre', 'center']);
const SAFE_ATTRS = new Set(['href', 'src', 'alt', 'title', 'width', 'height', 'align', 'valign', 'border', 'cellpadding', 'cellspacing', 'color', 'face', 'size', 'style', 'colspan', 'rowspan', 'bgcolor', 'dir']);

/**
 * HTML written in Metivo (a signature, an outgoing message), reduced to an
 * allow-list: formatting tags and a few attributes; links only to http(s),
 * mailto and tel; pictures only from https or small embedded images; styles
 * without anything that loads or repositions. Everything else is dropped, and
 * a stray "<" becomes text. Unlike cleanHtml (which only has to survive a
 * locked frame) this output is sent to other people and kept in settings.
 */
export function safeHtml(html, max = 200000) {
  const src = String(html ?? '').slice(0, max)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|iframe|object|embed|svg|math|template|noscript|title|head|form|select|textarea|button)\b[\s\S]*?<\/\1\s*>/gi, '');
  return src.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>|</g, (all, slash, tag, attrs) => {
    if (all === '<') return '&lt;';
    const name = tag.toLowerCase();
    if (!SAFE_TAGS.has(name)) return '';
    if (slash) return `</${name}>`;
    let kept = '';
    attrs.replace(/([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g, (m, key, dq, sq, bare) => {
      const k = key.toLowerCase();
      const v = (dq ?? sq ?? bare ?? '').trim();
      if (!SAFE_ATTRS.has(k)) return '';
      if (k === 'href' && !/^(https?:|mailto:|tel:)/i.test(v)) return '';
      if (k === 'src' && !/^(https:\/\/|data:image\/(png|jpeg|gif|webp);base64,)/i.test(v)) return '';
      if (k === 'style' && /url\s*\(|expression|@import|position\s*:|behavior|javascript|-moz-binding/i.test(v)) return '';
      kept += ` ${k}="${v.replace(/&(?!#?\w+;)/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`;
      return '';
    });
    if (name === 'a') kept += ' target="_blank" rel="noopener noreferrer"';
    return `<${name}${kept}>`;
  });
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
    messages: messages.map((m) => ({
      id: m.id,
      from: fromName(m.from),
      sent: m.sent,
      at: m.at,
      text: m.text,
      // The screen shows the formatted message in a frame when there is one, and offers pictures from the internet when it has any.
      formatted: Boolean(m.html),
      remoteImages: /<img\b[^>]*\ssrc\s*=\s*["']?https?:/i.test(m.html ?? ''),
      attachments: m.attachments,
      // Files to open or download; pictures shown inside the message itself are left out of the list.
      files: (m.files ?? []).filter((f) => !(f.cid && (m.html ?? '').includes(`cid:${f.cid}`))).map((f) => ({ index: f.index, name: f.name, mime: f.mime, size: f.size })),
    })),
  };
}

/** One message of a conversation of that screen, after the same checks as reading it; 404 otherwise. */
async function messageOf(deps, ctx, kind, id, threadId, messageId) {
  if (!THREAD_ID.test(String(threadId ?? '')) || !MESSAGE_ID.test(String(messageId ?? ''))) throw new HttpError(404, 'mail_not_found');
  const scope = await scopeOf(deps.db, ctx, kind, id);
  const box = await mailbox(deps, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Gmail is not connected.');
  const messages = await box.app.thread(box.tokens, threadId);
  const message = messages && belongs(scope, messages) ? messages.find((m) => m.id === messageId) : null;
  if (!message) throw new HttpError(404, 'mail_not_found');
  return { box, message };
}

/**
 * A message's formatted text as a safe page of its own (see cleanHtml).
 * `fileBase` is the address its files are served from, so pictures carried
 * inside the message can be shown.
 */
export async function messageHtml(deps, ctx, kind, id, threadId, messageId, fileBase) {
  const { message } = await messageOf(deps, ctx, kind, id, threadId, messageId);
  if (!message.html) throw new HttpError(404, 'mail_not_found');
  return cleanHtml(message.html, (cid) => { const file = message.files.find((f) => f.cid === cid && f.mime.startsWith('image/')); return file ? `${fileBase}/${file.index}` : null; });
}

/** One file of a message: { bytes, name, mime, inline }. inline: it may open in the browser (pictures, PDFs). */
export async function messageFile(deps, ctx, kind, id, threadId, messageId, index) {
  const { box, message } = await messageOf(deps, ctx, kind, id, threadId, messageId);
  const file = /^\d{1,2}$/.test(String(index)) ? message.files.find((f) => f.index === Number(index)) : null;
  if (!file) throw new HttpError(404, 'mail_not_found');
  if (file.size > MAX_FILE_BYTES) throw new HttpError(413, 'mail_file_too_large', 'That file is too large to open here. Open it in Gmail.');
  const bytes = await box.app.attachment(box.tokens, message.id, file.attachmentId);
  if (!bytes) throw new HttpError(404, 'mail_not_found');
  const inline = INLINE_FILES.includes(file.mime);
  return { bytes, name: file.name, mime: inline ? file.mime : 'application/octet-stream', inline };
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
  // The formatted version, when the screen sent one (bold, colours, links, the signature): allow-listed before it leaves.
  const html = typeof input.html === 'string' && input.html.trim() ? safeHtml(input.html) : '';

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
  const sent = await box.app.send(box.tokens, { to, cc, subject, text, html, ...reply });
  await withTenant(deps.db, ctx, (tx) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'mail.sent', target: subject.slice(0, 200), detail: { recipients: to.length + cc.length, reply: Boolean(reply.threadId) } }));
  return { threadId: sent.threadId };
}
