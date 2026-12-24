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
//     with its client's people across all the client's jobs, or whose subject
//     names the job. A conversation is opened or answered only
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
// The most addresses one screen searches by (a job's client side across all its jobs); each adds three terms to the
// Gmail search, which stays well inside its length limit at this size.
const MAX_SEARCH_ADDRESSES = 25;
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
      `SELECT p.id, p.name, p.client_id AS "clientId", p.client_email AS "clientEmail", p.client_pm_email AS "pmEmail",
              (SELECT k.email FROM coordinators k WHERE k.id = p.coordinator_id) AS "coordinatorEmail" FROM projects p WHERE p.id = $1`,
      [id],
    )).rows[0];
    if (!job) throw new HttpError(404, 'project_not_found');
    // A job's E-mail tab searches all the conversation with its client, across every job of that client (owner,
    // 2026-12-18): mail to or from the client's own addresses (profile, billing, contacts) and each of its jobs' client
    // e-mail, client PM and coordinator, plus mail whose subject names this job. Since 2026-12-24 listMail then keeps
    // only this job's own mail and the client's general mail (ownThread). A job
    // with no client record uses its own people. Each conversation is tied to the job its subject names.
    const jobs = job.clientId ? (await tx.query(
      `SELECT p.id, p.name, p.client_email AS "clientEmail", p.client_pm_email AS "pmEmail",
              (SELECT k.email FROM coordinators k WHERE k.id = p.coordinator_id) AS "coordinatorEmail"
         FROM projects p WHERE p.client_id = $1 ORDER BY p.created_at DESC`,
      [job.clientId],
    )).rows : [job];
    const client = job.clientId ? (await tx.query('SELECT email, billing_email AS "billingEmail" FROM clients WHERE id = $1', [job.clientId])).rows[0] : null;
    const contacts = job.clientId ? (await tx.query('SELECT email FROM client_contacts WHERE client_id = $1 ORDER BY created_at', [job.clientId])).rows : [];
    // This job's own people come first, so they are kept when the list is cut to the search's size.
    const addresses = plainAddresses([
      job.clientEmail, job.pmEmail, job.coordinatorEmail, client?.email, client?.billingEmail, ...contacts.map((k) => k.email),
      ...jobs.flatMap((j) => [j.clientEmail, j.pmEmail, j.coordinatorEmail]),
    ]).slice(0, MAX_SEARCH_ADDRESSES);
    // A new message from a job goes to its coordinator first, else its client.
    return { selfId: job.id, jobName: job.name, addresses, to: plainAddresses([job.coordinatorEmail || job.clientEmail]), jobs: jobs.map((j) => ({ id: j.id, name: j.name })) };
  });
}

/** The Gmail search for a screen, or null when there is nothing to search by. */
function searchFor(scope) {
  // Braces mean "any of" in Gmail's search: any of the addresses, or (a job) its name in the subject.
  const terms = (scope.addresses ?? []).flatMap((a) => [`from:${a}`, `to:${a}`, `cc:${a}`]);
  if (scope.jobName) {
    // Only letters, digits, spaces and a few marks of the job's name go into the search.
    const name = scope.jobName.replace(/[^\p{L}\p{N} .#&'-]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (name.length >= 3) terms.push(`subject:"${name.replace(/'/g, ' ')}"`);
  }
  return terms.length === 0 ? null : `{${terms.join(' ')}}`;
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
  out = tidyGaps(out);
  return `<!doctype html><html><head><meta charset="utf-8"><style>${READING_STYLE}</style></head><body><div class="tectura-mail">${out}</div></body></html>`;
}

// A message as Tectura shows it (owner, 2026-12-16: "design the inner page with the same standards"): Tectura's font,
// text colour and spacing, a readable line length (about 75 characters) on a wide screen, lists, tables, quotes and
// links in its style. The sender's own emphasis (bold, highlight, colours, sizes) stays; only the typeface and line
// spacing are made Tectura's everywhere, since mail programs set their own (Calibri, Aptos, Times) on every line.
const READING_STYLE = [
  'html{-webkit-text-size-adjust:100%}',
  'body{margin:0;padding:12px 16px;color:#263020;background:#fff;font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;overflow-wrap:anywhere}',
  '.tectura-mail{max-width:720px}',
  '.tectura-mail :is(p,div,span,font,td,th,li,a,b,strong,i,em,u,h1,h2,h3,h4,h5,h6,blockquote){font-family:inherit!important}',
  '.tectura-mail :is(p,li,td,th,div){line-height:1.55!important}',
  '.tectura-mail p{margin:0 0 .75em!important}',
  '.tectura-mail p.MsoNormal,.tectura-mail p.MsoListParagraph{margin:0 0 .5em!important}',
  // The one blank line left where a mail program had several (tidyGaps) is a small gap, not a full line.
  '.tectura-mail p:empty{margin:0 0 .25em!important}',
  '.tectura-mail :is(h1,h2,h3,h4){margin:.9em 0 .4em;line-height:1.3;color:#263020}',
  '.tectura-mail h1{font-size:20px}.tectura-mail h2{font-size:18px}.tectura-mail :is(h3,h4){font-size:16px}',
  '.tectura-mail :is(ul,ol){margin:.25em 0 .9em;padding-left:1.4em}',
  '.tectura-mail li{margin:0 0 .3em!important}',
  '.tectura-mail a{color:#445739;text-decoration:underline;text-underline-offset:2px}',
  '.tectura-mail img{max-width:100%;height:auto}',
  '.tectura-mail table{max-width:100%;border-collapse:collapse}',
  '.tectura-mail td,.tectura-mail th{padding:4px 8px;vertical-align:top}',
  '.tectura-mail table[border]:not([border="0"]) :is(td,th){border:1px solid #dbe1d1}',
  '.tectura-mail blockquote{margin:.75em 0;padding:.1em 0 .1em 12px;border-left:3px solid #dbe1d1;color:#646e5a}',
  '.tectura-mail hr{border:0;border-top:1px solid #dbe1d1;margin:1em 0}',
  '.tectura-mail pre{white-space:pre-wrap;font-size:13.5px}',
].join('');

// An empty paragraph or block: only spaces, non-breaking spaces, line breaks or Outlook's empty <o:p>.
const EMPTY_BLOCK = /<(p|div)\b[^>]*>(?:\s|&nbsp;|&#160;|<br\s*\/?>|<o:p>\s*<\/o:p>|<span\b[^>]*>(?:\s|&nbsp;|&#160;)*<\/span>)*<\/\1\s*>/gi;

/**
 * Takes out the gaps mail programs leave: Outlook writes a blank line as an empty paragraph, often two or three in a
 * row, and starts and ends messages with them. A run of empty blocks becomes one, and none are left at the start or
 * the end. Line breaks inside text are kept.
 */
export function tidyGaps(html) {
  let out = String(html).replace(/<\/?o:p>/gi, '');
  out = out.replace(new RegExp(`(?:${EMPTY_BLOCK.source}\\s*){2,}`, 'gi'), '<p></p>');
  out = out.replace(new RegExp(`^(?:\\s*${EMPTY_BLOCK.source})+`, 'i'), '').replace(new RegExp(`(?:${EMPTY_BLOCK.source}\\s*)+$`, 'i'), '');
  return out.trim();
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
  if (scope.addresses?.length && messages.some((m) => [m.from, m.to, m.cc].flatMap(addressesIn).some((a) => scope.addresses.includes(a)))) return true;
  return Boolean(scope.jobName) && messages.some((m) => lower(m.subject).includes(lower(scope.jobName)));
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
    `SELECT token_cipher, lower(account_label) AS address FROM connections WHERE company_id = $1 AND provider = 'gmail' AND user_id = $2 AND token_cipher IS NOT NULL`,
    [ctx.companyId, ctx.userId],
  ))).rows[0];
  if (!row) return null;
  try {
    // `address` is the mailbox's own address (kept when it was connected).
    return { app, address: row.address ?? '', tokens: await app.refresh(await connectors.open(row.token_cipher)) };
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
  return { connected: true, to: scope.to, threads: scope.selfId ? threads.filter((t) => ownThread(scope, t)) : threads };
}

/**
 * On a job's E-mail tab, the job's own mail only (owner, 2026-12-24, replacing the 2026-12-18 "all the client's jobs"):
 * a conversation whose subject names this job, or the client's general mail, whose subject names none of the client's
 * other jobs. "Names" includes a job's own number, so "0005 CO1" belongs to Little Caesars - 0005, not 0003.
 */
function ownThread(scope, t) {
  const self = scope.jobs.find((j) => j.id === scope.selfId);
  // Two jobs at one store share a name (UPS 1450 in 2026 and 2027): mail naming that store shows on both.
  if (t.projectId) return t.projectId === scope.selfId || t.jobName === self?.name;
  const numbers = (text) => String(text).match(/\d{3,}/g) ?? [];
  const mine = new Set(numbers(self?.name ?? ''));
  const others = new Set(scope.jobs.filter((j) => j.id !== scope.selfId).flatMap((j) => numbers(j.name)).filter((n) => !mine.has(n)));
  return !numbers(t.subject).some((n) => others.has(n));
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
  // Reply all: also everyone else the last message went to, without this mailbox itself.
  const others = (header) => plainAddresses(addressesIn(header)).filter((a) => a !== box.address && !replyTo.includes(a));
  const replyAllCc = [...new Set([...(last.sent ? [] : others(last.to)), ...others(last.cc)])].slice(0, MAX_RECIPIENTS - replyTo.length);
  // An unsent message in the conversation can be opened again to finish it.
  const drafts = messages.some((m) => m.draft) ? await box.app.draftIds(box.tokens) : new Map();
  return {
    id: threadId,
    subject: String(messages[0].subject ?? '').slice(0, 300),
    hasAttachment: messages.some((m) => m.attachments.length > 0),
    replyTo,
    replyAllCc,
    messages: messages.map((m) => ({
      id: m.id,
      from: fromName(m.from),
      sent: m.sent,
      at: m.at,
      text: m.text,
      // The screen shows the formatted message in a frame when there is one, and offers pictures from the internet when it has any.
      formatted: Boolean(m.html),
      to: plainAddresses(addressesIn(m.to)).join(', '),
      cc: plainAddresses(addressesIn(m.cc)).join(', '),
      // For an unsent message: what is needed to open it in the writing form again.
      draft: m.draft ? { id: drafts.get(m.id) ?? null, subject: String(m.subject ?? '').slice(0, 250), bcc: plainAddresses(addressesIn(m.bcc)).join(', '), html: m.html ? safeHtml(m.html) : '' } : null,
      remoteImages: /<img\b[^>]*\ssrc\s*=\s*["']?https?:/i.test(m.html ?? ''),
      attachments: m.attachments,
      // Files to open or download; pictures shown inside the message itself are left out of the list.
      files: (m.files ?? []).filter((f) => !(f.cid && (m.html ?? '').includes(`cid:${f.cid}`))).map((f) => ({ index: f.index, name: f.name, mime: f.mime, size: f.size })),
    })),
  };
}

/**
 * What a conversation's files are, for the Mail list's tile (owner, 2026-12-16 mail redesign): how many photos and
 * PDFs it carries and where its first photo is (message and file index, for GET .../messages/:id/files/:index), so the
 * list can show a small picture of it. One read of the conversation, with the same checks as opening it. Photos larger
 * than files may be opened here are not offered as the picture.
 */
export async function threadFiles(deps, ctx, kind, id, threadId) {
  const thread = await readMail(deps, ctx, kind, id, threadId);
  const files = thread.messages.flatMap((m) => m.files.map((f) => ({ ...f, messageId: m.id })));
  const photos = files.filter((f) => /^image\/(jpeg|png|webp|gif|heic)$/i.test(f.mime));
  const first = photos.find((f) => f.size <= MAX_FILE_BYTES && f.mime.toLowerCase() !== 'image/heic');
  return {
    photos: photos.length,
    pdfs: files.filter((f) => f.mime === 'application/pdf' || /\.pdf$/i.test(f.name)).length,
    files: files.length,
    first: first ? { messageId: first.messageId, index: first.index } : null,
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

const MAX_FILES = 10;
// Gmail takes 25 MB a message once encoded; 18 MB of files leaves room for that.
const MAX_SEND_BYTES = 18 * 1024 * 1024;

/**
 * Checks what was written and returns it ready for Gmail. A draft may be
 * unfinished (nobody to send to, no subject, no text yet); a message being
 * sent may not. Addresses must be plain addresses, the subject one line, the
 * formatted text allow-listed, and files plain names with real base64.
 */
function written(input, { draft = false } = {}) {
  const typed = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/)).map((a) => String(a).trim()).filter(Boolean);
  const lists = Object.fromEntries(['to', 'cc', 'bcc'].map((key) => [key, plainAddresses(typed(input[key]))]));
  // Anything typed that is not a plain address is refused, not silently dropped.
  if (['to', 'cc', 'bcc'].some((key) => lists[key].length !== new Set(typed(input[key]).map(lower)).size)) throw invalid('Check the e-mail addresses.');
  if (!draft && lists.to.length === 0) throw invalid('Add who the e-mail goes to.');
  if (lists.to.length + lists.cc.length + lists.bcc.length > MAX_RECIPIENTS) throw invalid(`An e-mail can go to at most ${MAX_RECIPIENTS} addresses.`);
  // One line: a line break in a subject could otherwise start a new header.
  const subject = String(input.subject ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!draft && !subject) throw invalid('Add a subject.');
  if (subject.length > 250) throw invalid('The subject can be up to 250 characters.');
  const text = typeof input.text === 'string' ? input.text.replace(/\r\n/g, '\n').trim() : '';
  if (!draft && !text) throw invalid('Write a message.');
  if (text.length > 20000) throw invalid('The message can be up to 20,000 characters.');
  // The formatted version, when the screen sent one (bold, colours, links, the signature): allow-listed before it leaves.
  const html = typeof input.html === 'string' && input.html.trim() ? safeHtml(input.html) : '';
  const files = (Array.isArray(input.files) ? input.files : []).map((f) => {
    const name = String(f?.name ?? '').replace(/[\r\n"\\/]+/g, ' ').trim().slice(0, 200);
    const base64 = typeof f?.base64 === 'string' ? f.base64 : '';
    if (!name || !base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw invalid('One of the files could not be read. Attach it again.');
    const mime = /^[\w.+-]{1,60}\/[\w.+-]{1,80}$/.test(String(f.mime ?? '')) ? String(f.mime).toLowerCase() : 'application/octet-stream';
    return { name, mime, base64 };
  });
  if (files.length > MAX_FILES) throw invalid(`An e-mail can carry at most ${MAX_FILES} files.`);
  if (files.reduce((sum, f) => sum + f.base64.length * 0.75, 0) > MAX_SEND_BYTES) throw invalid('Those files are too large to send together (18 MB at most).');
  return { ...lists, subject, text, html, files };
}

/** Where a message being written belongs: inside a conversation of this screen (a reply), or nowhere (new). */
async function replyOf(box, scope, threadId) {
  if (threadId === undefined || threadId === null || threadId === '') return {};
  if (!THREAD_ID.test(String(threadId))) throw new HttpError(404, 'mail_not_found');
  const messages = await box.app.thread(box.tokens, threadId);
  if (!messages || !belongs(scope, messages)) throw new HttpError(404, 'mail_not_found');
  // The newest message that was really sent or received (not an unsent draft) is the one answered.
  const last = [...messages].reverse().find((m) => !m.draft) ?? messages[messages.length - 1];
  // Gmail's own ids of the message being answered; kept to one line each.
  const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 2000);
  return { threadId: String(threadId), inReplyTo: oneLine(last.messageId), references: oneLine(last.references) };
}

/** The files of a message being forwarded (the ones listed under it), fetched from Gmail to travel with the new message. */
async function forwarded(deps, ctx, kind, id, box, forward, already) {
  if (!forward) return [];
  const { message } = await messageOf(deps, ctx, kind, id, forward.threadId, forward.messageId);
  const out = [];
  let bytes = already;
  for (const file of message.files.filter((f) => !(f.cid && (message.html ?? '').includes(`cid:${f.cid}`))).slice(0, MAX_FILES)) {
    bytes += file.size;
    if (bytes > MAX_SEND_BYTES) throw invalid('The files of that message are too large to forward together (18 MB at most).');
    const base64 = await box.app.attachmentBase64(box.tokens, message.id, file.attachmentId);
    if (base64) out.push({ name: file.name.replace(/[\r\n"\\/]+/g, ' '), mime: /^[\w.+-]{1,60}\/[\w.+-]{1,80}$/.test(file.mime) ? file.mime : 'application/octet-stream', base64 });
  }
  return out;
}

/**
 * Sends a message from this person's Gmail: a new one, or with threadId an
 * answer inside that conversation of this screen. `forward`
 * ({ threadId, messageId }) sends that message's files along. With draftId
 * the draft it was written from is removed once it is sent.
 * @param input { to, cc?, bcc?, subject, text, html?, files?, threadId?, forward?, draftId? }
 */
export async function sendMail(deps, ctx, kind, id, input) {
  const message = written(input);
  const scope = await scopeOf(deps.db, ctx, kind, id);
  const box = await mailbox(deps, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Gmail is not connected.');
  const reply = await replyOf(box, scope, input.threadId);
  const extra = await forwarded(deps, ctx, kind, id, box, input.forward, message.files.reduce((sum, f) => sum + f.base64.length * 0.75, 0));
  const files = [...message.files, ...extra].slice(0, MAX_FILES);
  const sent = await box.app.send(box.tokens, { ...message, files, ...reply });
  if (typeof input.draftId === 'string' && THREAD_ID.test(input.draftId)) await box.app.draftDelete(box.tokens, input.draftId).catch(() => {});
  const recipients = message.to.length + message.cc.length + message.bcc.length;
  await withTenant(deps.db, ctx, (tx) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'mail.sent', target: message.subject.slice(0, 200), detail: { recipients, reply: Boolean(reply.threadId), files: files.length } }));
  return { threadId: sent.threadId };
}

/**
 * Keeps an unfinished message in the person's Gmail Drafts: a new draft, or
 * with draftId a new version of it. Nothing is sent to anyone.
 * @returns {{ draftId, threadId }}
 */
export async function saveDraft(deps, ctx, kind, id, input) {
  const message = written(input, { draft: true });
  const scope = await scopeOf(deps.db, ctx, kind, id);
  const box = await mailbox(deps, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Gmail is not connected.');
  const reply = await replyOf(box, scope, input.threadId);
  const draftId = typeof input.draftId === 'string' && THREAD_ID.test(input.draftId) ? input.draftId : null;
  return box.app.draftSave(box.tokens, { ...message, ...reply }, draftId);
}
