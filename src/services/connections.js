// src/services/connections.js
// Connections to outside services, kept together under Settings > Connections:
// Dropbox, Box, Google Drive, Monday.com, Gmail, Google Calendar, QuickBooks and Plaid. Serves
// /api/connections in src/app.js; shown by connectionsPanel and
// connectionScreen in public/app.js.
// Reads/writes: connections, connection_states, audit_log (0027).
//
// Business and security rules:
//   * Each company connects its own accounts; nothing is shared between
//     companies. Company connections are for owner and office
//     (settings.manage). Gmail and Google Calendar are personal: each person who
//     runs jobs (projects.edit) connects their own and sees only their own.
//   * Connecting uses the service's own sign-in page (OAuth). Metivo never
//     sees a password. What comes back (the tokens) is encrypted with a key
//     held only by the server (AES-GCM, CONNECTIONS_KEY) before it is stored,
//     and the database does not let a signed-in person's queries read it.
//   * A service can be connected only once Metivo is registered with it (its
//     client id and secret are set on the server). Until then it is listed as
//     not connected and "Connect" answers that it is not available yet.
//     Dropbox, QuickBooks and Google are wired up; the others get their sign-in
//     added as each registration is done.
//   * The choices on a connection's screen (settings) are saved now; the
//     work they switch on (reading the bid folder, sending invoices to
//     QuickBooks, ...) is built per service after it can be connected.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { safeHtml } from './mail.js';

const STATE_MINUTES = 10;

/** What can be chosen on each connection's screen: key -> kind and label. */
export const PROVIDERS = {
  dropbox: { label: 'Dropbox', group: 'Files', options: { bidFolder: ['path', 'Folder for new bid plans'], jobsFolder: ['path', 'Folder with the job folders'], copyJobFiles: ['switch', 'Copy new job files into each job’s linked folder'] } },
  box: { label: 'Box', group: 'Files', options: { copyJobFiles: ['switch', 'Copy job files to Box'] } },
  gdrive: { label: 'Google Drive', group: 'Files', options: { checkSheet: ['sheet', 'Check register spreadsheet'], copyJobFiles: ['switch', 'Copy job files to Google Drive'] } },
  monday: { label: 'Monday.com', group: 'Jobs', options: {} },
  // The signature is the person's own: it is put at the foot of what they write in Metivo (src/services/mailbox.js signature).
  // Google Calendar (src/services/gcal.js): personal like Gmail. Connected, it works both ways with nothing to choose:
  // the person's dated job steps go to a "Tectura" calendar in their Google account, and their own Google events
  // show on Jobs > Calendar.
  gcal: { label: 'Google Calendar', group: 'Calendar', personal: true, options: {} },
  gmail: { label: 'Gmail', group: 'E-Mail', personal: true, options: { signature: ['rich', 'Signature'], sendForCompany: ['switch', 'Send Tectura’s e-mails from this mailbox'], showOnJobs: ['switch', 'Show e-mail on jobs'] } },
  quickbooks: { label: 'QuickBooks', group: 'Accounting and bank', options: { invoices: ['switch', 'Invoices'], payments: ['switch', 'Payments received'], costs: ['switch', 'Costs and checks'] } },
  plaid: { label: 'Plaid', group: 'Accounting and bank', options: { matchPayments: ['switch', 'Match deposits to invoices'] } },
};

const unknown = () => new HttpError(404, 'connection_not_found', 'There is no such connection.');
// A company connection decides WHOSE outside account Metivo copies files to and reads money from (Dropbox and Google
// Drive receive contract files; the spreadsheet and QuickBooks fill the money ledgers). Connecting, disconnecting or
// re-pointing one is therefore the owner's (connections.manage, grantable), not everyone's who manages settings:
// otherwise the office could connect an account of its own and receive files it may not open in Metivo.
const mayUse = (ctx, provider) => ctx.permissions.includes(PROVIDERS[provider].personal ? 'projects.edit' : 'connections.manage');

const sha256 = async (text) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

// --- Gmail answers, read (used by the gmail connector below) -----------------------------------
const gmailRefused = (status) => (status === 401 || status === 403
  ? new HttpError(502, 'connection_failed', 'Gmail needs to be connected again.')
  : new HttpError(502, 'mail_failed', 'Gmail could not be reached. Try again.'));
const gmailHeader = (message, name) => (message.payload?.headers ?? []).find((h) => String(h.name).toLowerCase() === name)?.value ?? '';
/** When Gmail received the message, as an ISO time (UTC), or null. */
const gmailWhen = (message) => { const ms = Number(message.internalDate); return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null; };
const gmailDecode = (data) => new TextDecoder().decode(unb64(String(data ?? '').replace(/-/g, '+').replace(/_/g, '/')));
/** Every part of a message, flattened (a message is a tree of parts). */
const gmailParts = (part) => (part ? [part, ...(part.parts ?? []).flatMap(gmailParts)] : []);
/**
 * The words of a message: its plain-text part, else its HTML part with the
 * tags taken out. Never HTML: the screen shows this as plain text. Capped so
 * one huge message cannot fill the answer.
 */
function gmailText(payload) {
  const parts = gmailParts(payload).filter((p) => !p.filename && p.body?.data);
  const plain = parts.find((p) => p.mimeType === 'text/plain');
  const html = parts.find((p) => p.mimeType === 'text/html');
  let text = '';
  try {
    if (plain) text = gmailDecode(plain.body.data);
    else if (html) {
      text = gmailDecode(html.body.data)
        .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
        .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    }
  } catch {
    text = '';
  }
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 20000);
}
/** The names of a message's attached files. */
const gmailFiles = (payload) => gmailParts(payload).filter((p) => p.filename).map((p) => String(p.filename).slice(0, 200)).slice(0, 20);
/** The HTML part of a message as sent (not yet made safe: src/services/mail.js cleanHtml does that), or ''. */
function gmailHtml(payload) {
  const part = gmailParts(payload).find((p) => !p.filename && p.mimeType === 'text/html' && p.body?.data);
  try {
    return part ? gmailDecode(part.body.data).slice(0, 600000) : '';
  } catch {
    return '';
  }
}
/**
 * Every file of a message that Gmail keeps apart from it (attachments and
 * pictures shown inside the message), in the message's own order, so a file
 * can be named by its place: [{ index, name, mime, size, cid, attachmentId }].
 * `cid` is the name the message's HTML uses for a picture shown inside it.
 */
const gmailFileParts = (payload) => gmailParts(payload).filter((p) => p.body?.attachmentId).slice(0, 40).map((p, index) => ({
  index,
  name: String(p.filename || 'file').slice(0, 200),
  mime: String(p.mimeType ?? '').toLowerCase().slice(0, 100),
  size: Number(p.body.size) || 0,
  cid: String((p.headers ?? []).find((h) => String(h.name).toLowerCase() === 'content-id')?.value ?? '').replace(/^<|>$/g, ''),
  attachmentId: String(p.body.attachmentId),
}));

/** Base64 of bytes of any size (the short helper above spreads its bytes, which fails on large ones). */
function b64big(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
/**
 * One message as Gmail takes it (the whole message, base64url). `to`, `cc`
 * and `bcc` are lists of addresses the caller has checked; subject, replyTo,
 * inReplyTo and references are single lines; `html` is optional (the message
 * then carries text and HTML); `files` are [{ name, mime, base64 }] with a
 * plain file name and standard base64. Nothing here trusts its input to be
 * header-safe except by those rules, so the subject and file names are
 * encoded and cannot start a new header.
 */
function gmailRaw({ to = [], cc = [], bcc = [], subject = '', text = '', html = '', files = [], replyTo = '', inReplyTo = '', references = '' }) {
  const utf8 = (value) => b64big(new TextEncoder().encode(value));
  const wrap = (base64) => base64.replace(/(.{76})/g, '$1\r\n');
  const mark = () => `metivo-${b64(crypto.getRandomValues(new Uint8Array(12))).replace(/[^A-Za-z0-9]/g, '')}`;
  const plain = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(utf8(text))];
  const alt = mark();
  // With an HTML version the message carries both, and the reader's mail program picks one.
  const body = html
    ? [`Content-Type: multipart/alternative; boundary="${alt}"`, '', `--${alt}`, ...plain, `--${alt}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(utf8(html)), `--${alt}--`]
    : plain;
  const mixed = mark();
  const whole = files.length === 0 ? body : [
    `Content-Type: multipart/mixed; boundary="${mixed}"`, '', `--${mixed}`, ...body,
    ...files.flatMap((f) => {
      const name = `=?UTF-8?B?${utf8(f.name)}?=`;
      return [`--${mixed}`, `Content-Type: ${f.mime}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '', wrap(f.base64)];
    }),
    `--${mixed}--`,
  ];
  const lines = [
    to.length > 0 ? `To: ${to.join(', ')}` : null,
    cc.length > 0 ? `Cc: ${cc.join(', ')}` : null,
    // Gmail delivers to these and leaves the line out of what the others receive.
    bcc.length > 0 ? `Bcc: ${bcc.join(', ')}` : null,
    // Encoded so any language survives and nothing typed can become another header.
    `Subject: =?UTF-8?B?${utf8(subject)}?=`,
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : null,
    inReplyTo ? `References: ${[references, inReplyTo].filter(Boolean).join(' ')}` : null,
    replyTo ? `Reply-To: ${replyTo}` : null,
    'MIME-Version: 1.0',
    ...whole,
  ].filter((l) => l !== null);
  return utf8(lines.join('\r\n')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The server's side of the sign-in with each service, built once from the
 * environment. `env` holds CONNECTIONS_KEY (base64, 32 bytes) and, per
 * service, its client id and secret; `fetchFn` is replaceable for tests.
 */
/**
 * Dropbox's answer to a read, as words for the person. A missing permission (missing_scope) means the Dropbox app in
 * the Dropbox App Console needs files.metadata.read and files.content.read switched on, then Dropbox connected again.
 * Dropbox's own words are never shown.
 */
function dropboxReadError(status, body) {
  if (status === 401 && /missing_scope/.test(body)) return new HttpError(502, 'dropbox_permission', 'Dropbox needs permission to read files: switch on files.metadata.read and files.content.read for the Tectura app in the Dropbox App Console, then connect Dropbox again.');
  if (status === 401) return new HttpError(502, 'connection_failed', 'Dropbox needs to be connected again.');
  if (status === 409) return new HttpError(404, 'dropbox_not_found', 'That Dropbox folder or file is not there any more.');
  return new HttpError(502, 'connection_failed', 'Dropbox could not be reached. Try again.');
}

export function createConnectors(env = {}, fetchFn = fetch) {
  const apps = {
    dropbox: env.DROPBOX_CLIENT_ID && env.DROPBOX_CLIENT_SECRET && {
      authorize: (state, redirect) =>
        `https://www.dropbox.com/oauth2/authorize?${new URLSearchParams({ client_id: env.DROPBOX_CLIENT_ID, response_type: 'code', token_access_type: 'offline', redirect_uri: redirect, state })}`,
      // Trades the one-time code for tokens, then asks whose account it is.
      async exchange(code, redirect) {
        const res = await fetchFn('https://api.dropboxapi.com/oauth2/token', {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`${env.DROPBOX_CLIENT_ID}:${env.DROPBOX_CLIENT_SECRET}`)}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, grant_type: 'authorization_code', redirect_uri: redirect }),
        });
        if (!res.ok) throw new HttpError(502, 'connection_failed', 'Dropbox did not accept the sign-in. Try again.');
        const tokens = await res.json();
        const who = await fetchFn('https://api.dropboxapi.com/2/users/get_current_account', { method: 'POST', headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' }, body: 'null' });
        const account = who.ok ? await who.json() : {};
        return { tokens: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token }, accountLabel: account.name?.display_name || account.email || 'Dropbox account' };
      },
      // A fresh short-lived access token; Dropbox's refresh token stays the same.
      async refresh(tokens) {
        const res = await fetchFn('https://api.dropboxapi.com/oauth2/token', {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`${env.DROPBOX_CLIENT_ID}:${env.DROPBOX_CLIENT_SECRET}`)}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken }),
        });
        if (!res.ok) throw new HttpError(502, 'connection_failed', 'Dropbox needs to be connected again.');
        return { accessToken: (await res.json()).access_token, refreshToken: tokens.refreshToken };
      },
      // Adds one file. "add" with autorename never overwrites: a taken name
      // gets a number. The path travels in a header, which must be plain
      // ASCII, so other characters are written as \uXXXX escapes.
      // @returns { path, id }: the path Dropbox gave the file and its id, kept so a copy is never brought back in even
      // after its folder moves
      async upload(tokens, path, bytes) {
        const arg = JSON.stringify({ path, mode: 'add', autorename: true, mute: true }).replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
        const res = await fetchFn('https://content.dropboxapi.com/2/files/upload', { method: 'POST', headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/octet-stream', 'dropbox-api-arg': arg }, body: bytes });
        if (!res.ok) throw new HttpError(502, 'connection_failed', res.status === 401 ? 'Dropbox needs to be connected again.' : res.status === 409 ? 'Dropbox refused a file. Check the space left and that the app may add files.' : 'Dropbox could not be reached. It will be tried again.');
        const made = await res.json();
        return { path: made.path_display ?? path, id: made.id ?? null };
      },
      // Moves one file (by path or "id:...") to a new path (files/move_v2), giving it a number if the name is taken.
      // @returns { path, id } where it ended up. Used by Files > Move to folder (src/services/jobfiles.js).
      async move(tokens, from, to) {
        const res = await fetchFn('https://api.dropboxapi.com/2/files/move_v2', {
          method: 'POST',
          headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from_path: from, to_path: to, autorename: true }),
        });
        if (!res.ok) throw dropboxReadError(res.status, await res.text().catch(() => ''));
        const made = (await res.json()).metadata ?? {};
        return { path: made.path_display ?? to, id: made.id ?? null };
      },
      // One file or folder by path or "id:..." (files/get_metadata): { tag, name, path, pathLower, id }, or null when it
      // is not there any more. Used to follow a job folder that was moved or renamed.
      async metadata(tokens, pathOrId) {
        const res = await fetchFn('https://api.dropboxapi.com/2/files/get_metadata', {
          method: 'POST',
          headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ path: pathOrId }),
        });
        if (res.status === 409) return null;
        if (!res.ok) throw dropboxReadError(res.status, await res.text().catch(() => ''));
        const e = await res.json();
        return { tag: e['.tag'], name: e.name, path: e.path_display, pathLower: e.path_lower, id: e.id };
      },
      // One page of a folder (files/list_folder, or /continue with a cursor): { entries, cursor, hasMore }. Each entry is
      // { tag: 'file'|'folder', name, path (as Dropbox shows it), pathLower, id, size }. Needs the app's
      // files.metadata.read permission; without it Dropbox answers 401 and the message says what to switch on.
      async list(tokens, path, { cursor = null, recursive = false } = {}) {
        const res = await fetchFn(`https://api.dropboxapi.com/2/files/list_folder${cursor ? '/continue' : ''}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(cursor ? { cursor } : { path: path === '/' ? '' : path, recursive, include_deleted: false, limit: 500 }),
        });
        if (!res.ok) throw dropboxReadError(res.status, await res.text().catch(() => ''));
        const data = await res.json();
        return {
          entries: (data.entries ?? []).filter((e) => e['.tag'] === 'file' || e['.tag'] === 'folder').map((e) => ({ tag: e['.tag'], name: e.name, path: e.path_display, pathLower: e.path_lower, id: e.id, size: e.size ?? 0 })),
          cursor: data.cursor ?? null,
          hasMore: Boolean(data.has_more),
        };
      },
      // One file's bytes (files/download: the path or "id:..." travels in a header, as for upload). Needs the app's
      // files.content.read permission.
      async download(tokens, pathOrId) {
        const arg = JSON.stringify({ path: pathOrId }).replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
        const res = await fetchFn('https://content.dropboxapi.com/2/files/download', { method: 'POST', headers: { authorization: `Bearer ${tokens.accessToken}`, 'dropbox-api-arg': arg } });
        if (!res.ok) throw dropboxReadError(res.status, await res.text().catch(() => ''));
        return new Uint8Array(await res.arrayBuffer());
      },
      // Best effort: the stored tokens are deleted whether or not this answers.
      revoke: (tokens) => fetchFn('https://api.dropboxapi.com/2/auth/token/revoke', { method: 'POST', headers: { authorization: `Bearer ${tokens.accessToken}` } }),
    },
    // QuickBooks Online (Intuit). Sign-in comes back with the code and a
    // realmId, which names the set of books that was picked; every later
    // request needs it, so it is stored with the tokens. QUICKBOOKS_ENV
    // "sandbox" points at Intuit's practice companies (development keys work
    // only there); anything else means the real books.
    quickbooks: env.QUICKBOOKS_CLIENT_ID && env.QUICKBOOKS_CLIENT_SECRET && {
      authorize: (state, redirect) =>
        `https://appcenter.intuit.com/connect/oauth2?${new URLSearchParams({ client_id: env.QUICKBOOKS_CLIENT_ID, response_type: 'code', scope: 'com.intuit.quickbooks.accounting', redirect_uri: redirect, state })}`,
      async exchange(code, redirect, query = {}) {
        const realmId = String(query.realmId ?? '');
        // Digits only: it becomes part of a request address below.
        if (!/^\d{1,30}$/.test(realmId)) throw new HttpError(502, 'connection_failed', 'QuickBooks did not say which company was picked. Try again.');
        const res = await fetchFn('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`${env.QUICKBOOKS_CLIENT_ID}:${env.QUICKBOOKS_CLIENT_SECRET}`)}`, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, grant_type: 'authorization_code', redirect_uri: redirect }),
        });
        if (!res.ok) throw new HttpError(502, 'connection_failed', 'QuickBooks did not accept the sign-in. Try again.');
        const tokens = await res.json();
        const host = env.QUICKBOOKS_ENV === 'sandbox' ? 'sandbox-quickbooks.api.intuit.com' : 'quickbooks.api.intuit.com';
        const who = await fetchFn(`https://${host}/v3/company/${realmId}/companyinfo/${realmId}`, { headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' } });
        const info = who.ok ? await who.json() : {};
        return { tokens: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, realmId }, accountLabel: info.CompanyInfo?.CompanyName || 'QuickBooks company' };
      },
      // A fresh one-hour access token; Intuit may also hand back a new refresh token, which replaces the old.
      async refresh(tokens) {
        const res = await fetchFn('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`${env.QUICKBOOKS_CLIENT_ID}:${env.QUICKBOOKS_CLIENT_SECRET}`)}`, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken }),
        });
        if (!res.ok) throw new HttpError(502, 'connection_failed', 'QuickBooks needs to be connected again.');
        const fresh = await res.json();
        return { accessToken: fresh.access_token, refreshToken: fresh.refresh_token || tokens.refreshToken, realmId: tokens.realmId };
      },
      // Read-only: one query against the connected books. Returns QuickBooks' QueryResponse.
      async query(tokens, sql) {
        const host = env.QUICKBOOKS_ENV === 'sandbox' ? 'sandbox-quickbooks.api.intuit.com' : 'quickbooks.api.intuit.com';
        const res = await fetchFn(`https://${host}/v3/company/${tokens.realmId}/query?${new URLSearchParams({ query: sql, minorversion: '75' })}`, { headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' } });
        if (!res.ok) throw new HttpError(502, 'connection_failed', res.status === 401 || res.status === 403 ? 'QuickBooks needs to be connected again.' : 'QuickBooks could not be read. Try again.');
        return (await res.json()).QueryResponse ?? {};
      },
      revoke: (tokens) =>
        fetchFn('https://developer.api.intuit.com/v2/oauth2/tokens/revoke', {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`${env.QUICKBOOKS_CLIENT_ID}:${env.QUICKBOOKS_CLIENT_SECRET}`)}`, accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ token: tokens.refreshToken }),
        }),
    },
    // Google (Drive and Sheets), one sign-in for both. Metivo asks to read
    // spreadsheets (the check register) and to manage only the files it adds
    // itself (drive.file); it cannot see the rest of the Drive. access_type
    // "offline" with prompt "consent" is what makes Google hand back a
    // refresh token every time.
    gdrive: env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && {
      authorize: (state, redirect) =>
        `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, response_type: 'code', scope: 'openid email https://www.googleapis.com/auth/spreadsheets.readonly https://www.googleapis.com/auth/drive.file', access_type: 'offline', prompt: GOOGLE_PROMPT, redirect_uri: redirect, state })}`,
      async exchange(code, redirect) {
        const res = await fetchFn('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, grant_type: 'authorization_code', redirect_uri: redirect, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
        });
        if (!res.ok) throw new HttpError(502, 'connection_failed', 'Google did not accept the sign-in. Try again.');
        const tokens = await res.json();
        if (!tokens.refresh_token) throw new HttpError(502, 'connection_failed', 'Google did not allow Tectura to stay connected. Try again.');
        const who = await fetchFn('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
        const account = who.ok ? await who.json() : {};
        return { tokens: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token }, accountLabel: account.email || 'Google account' };
      },
      // A fresh one-hour access token; Google's refresh token stays the same.
      async refresh(tokens) {
        const res = await fetchFn('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
        });
        if (!res.ok) throw new HttpError(502, 'connection_failed', 'Google Drive needs to be connected again.');
        return { accessToken: (await res.json()).access_token, refreshToken: tokens.refreshToken };
      },
      // Read-only: a spreadsheet's tabs, as [{ gid, title }]. The id was checked to be letters, digits, - and _ only.
      async tabs(tokens, id) {
        const res = await fetchFn(`https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=${encodeURIComponent('sheets.properties(sheetId,title)')}`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (!res.ok) throw new HttpError(502, 'sheet_failed', res.status === 403 || res.status === 404 ? 'The connected Google account cannot open that spreadsheet.' : 'The spreadsheet could not be read. Try again.');
        return ((await res.json()).sheets ?? []).map((s) => ({ gid: s.properties.sheetId, title: s.properties.title }));
      },
      // Read-only: every cell of one tab, as the text the sheet shows.
      async values(tokens, id, title) {
        const res = await fetchFn(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(`'${title.replace(/'/g, "''")}'`)}`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (!res.ok) throw new HttpError(502, 'sheet_failed', 'The spreadsheet could not be read. Try again.');
        return (await res.json()).values ?? [];
      },
      revoke: (tokens) => fetchFn(`https://oauth2.googleapis.com/revoke?${new URLSearchParams({ token: tokens.refreshToken })}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } }),
    },
    // Google Calendar, with the same Google sign-in app as Drive and Gmail. Personal (see PROVIDERS). Full calendar
    // access (scope .../auth/calendar: read and write every calendar of the person), at the owner's request
    // (2026-12-21: "full access to google calendar read/write"). Tectura still writes job steps only to its own
    // "Tectura" calendar and only reads the main calendar; the wider permission leaves room for more. Used by
    // src/services/gcal.js.
    gcal: env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && (() => {
      const api = async (tokens, method, path, body) => {
        const res = await fetchFn(`https://www.googleapis.com/calendar/v3${path}`, {
          method,
          headers: { authorization: `Bearer ${tokens.accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        // Google's own words are never passed on; the status says enough (404: the calendar was deleted in Google).
        const json = res.status === 204 ? null : await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, json };
      };
      const failed = () => new HttpError(502, 'calendar_failed', 'Google Calendar did not answer. Try again in a minute.');
      return {
        authorize: (state, redirect) =>
          `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, response_type: 'code', scope: 'openid email https://www.googleapis.com/auth/calendar', access_type: 'offline', prompt: GOOGLE_PROMPT, redirect_uri: redirect, state })}`,
        async exchange(code, redirect) {
          const res = await fetchFn('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ code, grant_type: 'authorization_code', redirect_uri: redirect, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
          });
          if (!res.ok) throw new HttpError(502, 'connection_failed', 'Google did not accept the sign-in. Try again.');
          const tokens = await res.json();
          if (!tokens.refresh_token) throw new HttpError(502, 'connection_failed', 'Google did not allow Tectura to stay connected. Try again.');
          // The calendar box must be ticked on Google's screen (Google lets people untick it). Matched as a whole
          // word: narrower calendar scopes such as calendar.events.readonly also contain "auth/calendar".
          if (!String(tokens.scope ?? '').split(' ').includes('https://www.googleapis.com/auth/calendar')) {
            throw new HttpError(502, 'connection_failed', 'Google Calendar was not allowed on Google’s screen. Try again and tick the calendar box.');
          }
          const who = await fetchFn('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
          const account = who.ok ? await who.json() : {};
          return { tokens: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token }, accountLabel: account.email || 'Google account' };
        },
        // A fresh one-hour access token; the refresh token, and the Tectura calendar's id kept with it, stay.
        async refresh(tokens) {
          const res = await fetchFn('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
          });
          if (!res.ok) throw new HttpError(502, 'connection_failed', 'Google Calendar needs to be connected again.');
          return { ...tokens, accessToken: (await res.json()).access_token };
        },
        /** Makes the "Tectura" calendar in the person's Google account. @returns its id */
        async makeCalendar(tokens) {
          const out = await api(tokens, 'POST', '/calendars', { summary: 'Tectura', description: 'Job steps from Tectura. Changes made here are replaced by Tectura.', timeZone: 'America/Los_Angeles' });
          if (!out.ok || !out.json?.id) throw failed();
          return out.json.id;
        },
        /**
         * Events of one calendar between two moments, every page, repeating events opened into single ones, as Google
         * gives them. In Pacific time, so an event's dateTime starts with its Pacific day. @returns null when the
         * calendar is gone (deleted in Google)
         */
        async listEvents(tokens, calendarId, timeMin, timeMax) {
          const items = [];
          let pageToken = '';
          for (let page = 0; page < 20; page += 1) {
            const q = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', timeMin, timeMax, maxResults: '250', timeZone: 'America/Los_Angeles', ...(pageToken ? { pageToken } : {}) });
            const out = await api(tokens, 'GET', `/calendars/${encodeURIComponent(calendarId)}/events?${q}`);
            if (out.status === 404 || out.status === 410) return null;
            if (!out.ok) throw failed();
            items.push(...(out.json?.items ?? []));
            pageToken = out.json?.nextPageToken ?? '';
            if (!pageToken) break;
          }
          return items;
        },
        /** Writes one event under its own id: made when new, replaced when it is there already (also once deleted). */
        async putEvent(tokens, calendarId, event) {
          const at = `/calendars/${encodeURIComponent(calendarId)}/events`;
          let out = await api(tokens, 'POST', at, event);
          if (out.status === 409) out = await api(tokens, 'PUT', `${at}/${encodeURIComponent(event.id)}`, { ...event, status: 'confirmed' });
          if (!out.ok) throw failed();
        },
        async deleteEvent(tokens, calendarId, eventId) {
          const out = await api(tokens, 'DELETE', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
          if (!out.ok && out.status !== 404 && out.status !== 410) throw failed();
        },
        revoke: (tokens) => fetchFn(`https://oauth2.googleapis.com/revoke?${new URLSearchParams({ token: tokens.refreshToken })}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } }),
      };
    })(),
    // Gmail, with the same Google sign-in app as Drive. Personal: each person connects their own
    // mailbox (see PROVIDERS). Three permissions: gmail.readonly to list and read conversations,
    // gmail.send to send, and gmail.modify to mark read, star, archive and move to Trash (it
    // cannot delete mail for good). Used by src/services/mail.js (E-mail tabs of jobs,
    // coordinators and clients) and src/services/mailbox.js (the Mail section and its index).
    gmail: env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && {
      authorize: (state, redirect) =>
        `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, response_type: 'code', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify', access_type: 'offline', prompt: GOOGLE_PROMPT, redirect_uri: redirect, state })}`,
      async exchange(code, redirect) {
        const res = await fetchFn('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, grant_type: 'authorization_code', redirect_uri: redirect, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
        });
        if (!res.ok) throw new HttpError(502, 'connection_failed', 'Google did not accept the sign-in. Try again.');
        const tokens = await res.json();
        if (!tokens.refresh_token) throw new HttpError(502, 'connection_failed', 'Google did not allow Tectura to stay connected. Try again.');
        // The person may untick the mailbox on Google's screen; without it there is nothing to read.
        if (!String(tokens.scope ?? '').includes('gmail.readonly')) throw new HttpError(502, 'connection_failed', 'Gmail was not allowed on Google’s screen. Try again and tick the box for e-mail.');
        // Sending (Tectura's invitations and sign-in codes, and replies written in Tectura) needs its own box on Google's
        // screen; a mailbox connected without it reads mail but every send is refused (owner, 2026-12-22).
        if (!String(tokens.scope ?? '').split(' ').includes('https://www.googleapis.com/auth/gmail.send')) throw new HttpError(502, 'connection_failed', 'Sending e-mail was not allowed on Google’s screen. Connect again and tick every box, including “Send email on your behalf”.');
        const who = await fetchFn('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
        const account = who.ok ? await who.json() : {};
        return { tokens: { accessToken: tokens.access_token, refreshToken: tokens.refresh_token }, accountLabel: account.email || 'Gmail account' };
      },
      // A fresh one-hour access token; Google's refresh token stays the same.
      async refresh(tokens) {
        const res = await fetchFn('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
        });
        if (!res.ok) {
          // Google's error code (invalid_grant: the sign-in was revoked or expired; unauthorized_client: the app's keys
          // changed) says what to fix. It names no person or message, so it may be logged; Google's description is not kept.
          const err = new HttpError(502, 'connection_failed', 'Gmail needs to be connected again.');
          err.reason = `refresh:${String((await res.json().catch(() => ({}))).error ?? res.status).replace(/[^a-z0-9_]/gi, '').slice(0, 40)}`;
          throw err;
        }
        return { accessToken: (await res.json()).access_token, refreshToken: tokens.refreshToken };
      },
      /**
       * Read-only: the newest conversations matching a Gmail search (built by
       * src/services/mail.js from checked values only), as
       * [{ id, subject, from, sent, on, count }]: the subject of the first
       * message, who the last one is from, whether this mailbox sent it, its
       * day (YYYY-MM-DD, UTC) and how many messages there are. Headers only.
       */
      async threads(tokens, q, max) {
        const headers = { authorization: `Bearer ${tokens.accessToken}` };
        const list = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/threads?${new URLSearchParams({ q, maxResults: String(max) })}`, { headers });
        if (!list.ok) throw gmailRefused(list.status);
        const ids = ((await list.json()).threads ?? []).slice(0, max);
        const out = await Promise.all(ids.map(async ({ id }) => {
          const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`, { headers });
          if (!res.ok) return null;
          const t = await res.json();
          const all = t.messages ?? [];
          if (all.length === 0) return null;
          const last = all[all.length - 1];
          return { id: String(t.id), subject: gmailHeader(all[0], 'subject'), from: gmailHeader(last, 'from'), sent: (last.labelIds ?? []).includes('SENT'), on: gmailWhen(last)?.slice(0, 10) ?? null, count: all.length };
        }));
        return out.filter(Boolean);
      },
      /** The mailbox's address and Gmail's marker for "everything up to now" (the start of a sync). */
      async profile(tokens) {
        const res = await fetchFn('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (!res.ok) throw gmailRefused(res.status);
        const me = await res.json();
        return { email: String(me.emailAddress ?? '').toLowerCase(), historyId: String(me.historyId ?? '') };
      },
      /** Read-only: one page of conversation ids for a search, as { ids, next } (next is the cursor of the following page, or null). */
      async threadIds(tokens, { q = '', pageToken = null, max = 50 } = {}) {
        const query = new URLSearchParams({ maxResults: String(max) });
        if (q) query.set('q', q);
        if (pageToken) query.set('pageToken', pageToken);
        const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/threads?${query}`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (!res.ok) throw gmailRefused(res.status);
        const body = await res.json();
        return { ids: (body.threads ?? []).map((t) => String(t.id)), next: body.nextPageToken ? String(body.nextPageToken) : null };
      },
      /**
       * Read-only: what the Mail list shows of one conversation, from headers
       * only: { id, subject, snippet, senders, addresses, lastAt, count, unread,
       * starred, labels }. `senders` reads like Gmail's list ("me, Dana Sample");
       * `addresses` are all From/To/Cc addresses, lower case. null when the
       * conversation is gone from the mailbox.
       */
      async threadMeta(tokens, id) {
        const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (res.status === 404) return null;
        if (!res.ok) throw gmailRefused(res.status);
        const t = await res.json();
        const all = t.messages ?? [];
        if (all.length === 0) return null;
        const last = all[all.length - 1];
        const has = (label) => all.some((m) => (m.labelIds ?? []).includes(label));
        const name = (m) => { const from = gmailHeader(m, 'from').trim(); return (from.match(/^"?([^"<]*?)"?\s*<[^>]*>$/)?.[1] || from.replace(/[<>]/g, '')).trim(); };
        const names = [...new Set(all.map((m) => ((m.labelIds ?? []).includes('SENT') ? 'me' : name(m))).filter(Boolean))];
        const addresses = [...new Set(all.flatMap((m) => ['from', 'to', 'cc'].flatMap((h) => gmailHeader(m, h).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g) ?? [])).map((a) => a.toLowerCase()))];
        return {
          id: String(t.id),
          subject: gmailHeader(all[0], 'subject'),
          snippet: String(last.snippet ?? ''),
          senders: names.slice(0, 3).join(', '),
          addresses: addresses.slice(0, 50),
          lastAt: gmailWhen(last),
          count: all.length,
          unread: has('UNREAD'),
          starred: has('STARRED'),
          labels: [...new Set(all.flatMap((m) => m.labelIds ?? []))].map(String).slice(0, 50),
        };
      },
      /**
       * Read-only: which conversations changed since a history marker, oldest
       * change first, stopping once `max` conversations are collected, as
       * { ids, historyId } where historyId is the marker to continue from.
       * null when Gmail no longer keeps history that far back (the caller
       * starts over).
       */
      async history(tokens, startHistoryId, max) {
        const ids = [];
        let marker = String(startHistoryId);
        let pageToken = null;
        for (let page = 0; page < 5; page += 1) {
          const query = new URLSearchParams({ startHistoryId: String(startHistoryId), maxResults: '100' });
          if (pageToken) query.set('pageToken', pageToken);
          const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/history?${query}`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
          if (res.status === 404) return null;
          if (!res.ok) throw gmailRefused(res.status);
          const body = await res.json();
          for (const record of body.history ?? []) {
            const touched = [...(record.messages ?? []), ...(record.messagesAdded ?? []).map((x) => x.message), ...(record.messagesDeleted ?? []).map((x) => x.message), ...(record.labelsAdded ?? []).map((x) => x.message), ...(record.labelsRemoved ?? []).map((x) => x.message)]
              .map((m) => m?.threadId).filter(Boolean).map(String);
            const fresh = [...new Set(touched)].filter((id) => !ids.includes(id));
            // A record is taken whole or not at all, so the marker never skips a change.
            if (ids.length + fresh.length > max && ids.length > 0) return { ids, historyId: marker };
            ids.push(...fresh);
            marker = String(record.id);
          }
          pageToken = body.nextPageToken ?? null;
          if (!pageToken) return { ids, historyId: String(body.historyId ?? marker) };
        }
        return { ids, historyId: marker };
      },
      /**
       * Changes a conversation's labels (mark read: remove UNREAD; star: add
       * STARRED; archive: remove INBOX) or moves it to or out of Trash. Nothing
       * is ever deleted for good. A mailbox connected before this permission
       * was added answers 403: the caller asks the person to connect again.
       */
      async modify(tokens, id, { add = [], remove = [], trash = null }) {
        const base = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(id)}`;
        const res = trash === null
          ? await fetchFn(`${base}/modify`, { method: 'POST', headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }) })
          : await fetchFn(`${base}/${trash ? 'trash' : 'untrash'}`, { method: 'POST', headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (res.status === 403) throw new HttpError(409, 'mail_reconnect', 'Connect Gmail again to allow this.');
        if (res.status === 404) throw new HttpError(404, 'mail_not_found');
        if (!res.ok) throw gmailRefused(res.status);
      },
      /**
       * Read-only: one conversation in full, oldest message first, as
       * [{ id, from, to, cc, at, sent, text, attachments, messageId, references, subject }].
       * `text` is the plain-text part (or the HTML part with its tags removed);
       * `attachments` are file names only, the files themselves are not fetched.
       * null when Gmail has no such conversation in this mailbox.
       */
      async thread(tokens, id) {
        const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(id)}?format=full`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (res.status === 404 || res.status === 400) return null;
        if (!res.ok) throw gmailRefused(res.status);
        return ((await res.json()).messages ?? []).map((m) => ({
          id: String(m.id),
          subject: gmailHeader(m, 'subject'),
          from: gmailHeader(m, 'from'),
          to: gmailHeader(m, 'to'),
          cc: gmailHeader(m, 'cc'),
          at: gmailWhen(m),
          sent: (m.labelIds ?? []).includes('SENT'),
          draft: (m.labelIds ?? []).includes('DRAFT'),
          bcc: gmailHeader(m, 'bcc'),
          text: gmailText(m.payload),
          html: gmailHtml(m.payload),
          attachments: gmailFiles(m.payload),
          files: gmailFileParts(m.payload),
          messageId: gmailHeader(m, 'message-id'),
          references: gmailHeader(m, 'references'),
        }));
      },
      /** Read-only: the bytes of one file of a message, or null when Gmail does not have it. */
      async attachment(tokens, messageId, attachmentId) {
        const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (res.status === 404 || res.status === 400) return null;
        if (!res.ok) throw gmailRefused(res.status);
        return unb64(String((await res.json()).data ?? '').replace(/-/g, '+').replace(/_/g, '/'));
      },
      /** Read-only: one file of a message as standard base64 (to pass on when forwarding), or null. */
      async attachmentBase64(tokens, messageId, attachmentId) {
        const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (res.status === 404 || res.status === 400) return null;
        if (!res.ok) throw gmailRefused(res.status);
        const data = String((await res.json()).data ?? '').replace(/-/g, '+').replace(/_/g, '/');
        return data + '='.repeat((4 - (data.length % 4)) % 4);
      },
      /**
       * Sends one message from this mailbox (it also lands in its Sent
       * folder). The message is described as for gmailRaw above (addresses
       * already checked by the caller, optional HTML and files). With threadId
       * and inReplyTo it joins that conversation. @returns {{ id, threadId }}
       */
      async send(tokens, message) {
        const raw = gmailRaw(message);
        const res = await fetchFn('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(message.threadId ? { raw, threadId: message.threadId } : { raw }),
        });
        // A mailbox connected before sending was added lacks that permission: Google answers 403.
        if (res.status === 403) throw new HttpError(409, 'mail_reconnect', 'Connect Gmail again to allow sending.');
        if (!res.ok) throw gmailRefused(res.status);
        const sent = await res.json();
        return { id: String(sent.id), threadId: String(sent.threadId ?? sent.id) };
      },
      /**
       * Keeps an unfinished message in the mailbox's Drafts (a new draft, or
       * with draftId a new version of that one). Same message shape as send().
       * @returns {{ draftId, threadId }}
       */
      async draftSave(tokens, message, draftId = null) {
        const raw = gmailRaw(message);
        const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/drafts${draftId ? `/${encodeURIComponent(draftId)}` : ''}`, {
          method: draftId ? 'PUT' : 'POST',
          headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ message: message.threadId ? { raw, threadId: message.threadId } : { raw } }),
        });
        if (res.status === 403) throw new HttpError(409, 'mail_reconnect', 'Connect Gmail again to allow drafts.');
        if (res.status === 404) throw new HttpError(404, 'mail_not_found');
        if (!res.ok) throw gmailRefused(res.status);
        const draft = await res.json();
        return { draftId: String(draft.id), threadId: String(draft.message?.threadId ?? '') };
      },
      /** Removes a draft (after it was sent, or when it is discarded). A draft already gone is fine. */
      async draftDelete(tokens, draftId) {
        const res = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (!res.ok && res.status !== 404) throw gmailRefused(res.status);
      },
      /** Read-only: which draft each draft message belongs to, as a Map of message id -> draft id (the newest 100 drafts). */
      async draftIds(tokens) {
        const res = await fetchFn('https://gmail.googleapis.com/gmail/v1/users/me/drafts?maxResults=100', { headers: { authorization: `Bearer ${tokens.accessToken}` } });
        if (!res.ok) throw gmailRefused(res.status);
        return new Map(((await res.json()).drafts ?? []).map((d) => [String(d.message?.id), String(d.id)]));
      },
      revoke: (tokens) => fetchFn(`https://oauth2.googleapis.com/revoke?${new URLSearchParams({ token: tokens.refreshToken })}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } }),
    },
    // Monday.com, read-only (boards:read), to bring a company's jobs over
    // (src/services/monday.js). Monday's OAuth 2.1: PKCE is required on
    // sign-in, the code is exchanged at the oauth_ms token address (the older
    // /oauth2/token answers "Invalid authorization code" for these codes), the
    // access token expires, and the refresh token is single-use: each refresh
    // hands back a new one that must be stored at once, because using an old
    // one again makes Monday revoke the whole connection.
    monday: env.MONDAY_CLIENT_ID && env.MONDAY_CLIENT_SECRET && {
      authorize: (state, redirect, challenge) => `https://auth.monday.com/oauth2/authorize?${new URLSearchParams({ client_id: env.MONDAY_CLIENT_ID, response_type: 'code', redirect_uri: redirect, state, code_challenge: challenge, code_challenge_method: 'S256' })}`,
      // One token request (first exchange or refresh). @returns tokens with the time the access token runs out
      async token(fields, problem) {
        const res = await fetchFn('https://auth.monday.com/oauth_ms/oauth/token', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({ ...fields, client_id: env.MONDAY_CLIENT_ID, client_secret: env.MONDAY_CLIENT_SECRET }),
        });
        const answer = await res.json().catch(() => ({}));
        if (!res.ok || !answer.access_token) {
          // Monday's own reason (an OAuth error name such as "invalid_grant"), never the code or a key, so a failed sign-in can be diagnosed from the logs.
          console.error(`Monday.com token request refused: ${res.status} ${String(answer.error ?? '').slice(0, 60)} ${String(answer.error_description ?? '').slice(0, 160)}`);
          throw new HttpError(502, 'connection_failed', problem);
        }
        // A missing lifetime is treated as short, so the next use refreshes rather than trusting a stale token.
        return { accessToken: answer.access_token, refreshToken: answer.refresh_token ?? fields.refresh_token ?? null, expiresAt: Date.now() + (Number(answer.expires_in) > 0 ? Number(answer.expires_in) : 300) * 1000 };
      },
      async exchange(code, redirect, query = {}) {
        const tokens = await this.token({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: query.verifier ?? '' }, 'Monday.com did not accept the sign-in. Try again.');
        // The account's name, when the app may read it; otherwise a plain label.
        const who = await this.query(tokens, 'query { me { account { name } } }').catch(() => ({}));
        return { tokens, accountLabel: who.me?.account?.name || 'Monday.com account' };
      },
      /** Whether the access token is still good for a couple of minutes. */
      fresh: (tokens) => Number(tokens.expiresAt) - Date.now() > 120_000 || !tokens.refreshToken,
      refresh(tokens) {
        return this.token({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken }, 'Monday.com needs to be connected again.');
      },
      // Read-only: one GraphQL query. Monday answers 200 with "errors" when a query is refused.
      async query(tokens, query, variables = {}) {
        const res = await fetchFn('https://api.monday.com/v2', { method: 'POST', headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json', 'api-version': '2025-04' }, body: JSON.stringify({ query, variables }) });
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || body.errors || body.error_message || !body.data) {
          // The kind of refusal only (status and Monday's error code), for the logs.
          console.error(`Monday.com query refused: ${res.status} ${String(body?.error_code ?? body?.errors?.[0]?.extensions?.code ?? '').slice(0, 60)} ${String(body?.error_message ?? body?.errors?.[0]?.message ?? '').slice(0, 160)}`);
          throw new HttpError(502, 'connection_failed', res.status === 401 || res.status === 403 ? 'Monday.com needs to be connected again.' : 'Monday.com could not be read. Try again.');
        }
        return body.data;
      },
      /**
       * One file's bytes from the short-lived link Monday gave for it, or null
       * when it cannot be fetched or is larger than max. The link is Monday's
       * own answer, but only an https address is ever followed and no token
       * is sent with it: the link itself is the permission.
       */
      async download(url, max) {
        if (!/^https:\/\//i.test(String(url ?? ''))) return null;
        const res = await fetchFn(url);
        if (!res.ok || Number(res.headers.get('content-length') ?? 0) > max) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        return bytes.length > max ? null : bytes;
      },
    },
  };
  const key = env.CONNECTIONS_KEY ? crypto.subtle.importKey('raw', unb64(env.CONNECTIONS_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']) : null;
  return {
    // Without the encryption key nothing may be connected: tokens are never stored readable.
    app: (provider) => (key && apps[provider]) || null,
    async seal(value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key, new TextEncoder().encode(JSON.stringify(value))));
      return `${b64(iv)}.${b64(sealed)}`;
    },
    async open(text) {
      const [iv, sealed] = text.split('.').map(unb64);
      return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await key, sealed)));
    },
  };
}

/** Every service this person may use, with what the company (or they) have set and connected. */
export async function listConnections(tx, ctx, connectors) {
  const { rows } = await tx.query(
    `SELECT c.provider, c.settings, c.account_label AS "accountLabel",
            to_char(c.connected_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "connectedOn",
            (SELECT COALESCE(NULLIF(u.full_name, ''), u.email) FROM users u WHERE u.id = c.connected_by) AS "connectedBy"
       FROM connections c`,
  );
  const plaidBanks = ctx.permissions.includes('connections.manage') ? (await tx.query('SELECT count(*)::int AS n FROM plaid_items')).rows[0].n : 0;
  return Object.entries(PROVIDERS)
    .filter(([provider]) => mayUse(ctx, provider))
    .map(([provider, p]) => {
      const row = rows.find((r) => r.provider === provider);
      return {
        provider,
        label: p.label,
        group: p.group,
        personal: p.personal === true,
        available: connectors.app(provider) !== null,
        // The bank feed keeps its banks in plaid_items (src/services/plaid.js), not in a connection row.
        connected: provider === 'plaid' ? plaidBanks > 0 : Boolean(row?.connectedOn),
        accountLabel: row?.accountLabel ?? null,
        connectedOn: row?.connectedOn ?? null,
        connectedBy: row?.connectedBy ?? null,
        // When the company's automatic e-mails last failed from this mailbox (companymail.js), for a "connect again" note.
        sendFailedAt: row?.settings?.sendFailedAt ?? null,
        // A project manager is not offered the company-wide sending switch.
        options: Object.entries(p.options).filter(([key]) => key !== 'sendForCompany' || ctx.permissions.includes('settings.manage')).map(([key, [kind, label]]) => ({ key, kind, label, value: row?.settings?.[key] ?? (kind === 'switch' ? false : '') })),
      };
    });
}

/** Saves the choices on one connection's screen; unknown keys are ignored. */
export async function saveSettings(tx, ctx, provider, input) {
  const p = PROVIDERS[provider];
  if (!p) throw unknown();
  if (!mayUse(ctx, provider)) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
  const settings = {};
  for (const [key, [kind]] of Object.entries(p.options)) {
    const value = input?.[key];
    // Lending a mailbox to the company's automatic e-mails (src/services/companymail.js) is for owner and office only.
    if (kind === 'switch') settings[key] = value === true && (key !== 'sendForCompany' || ctx.permissions.includes('settings.manage'));
    else if (kind === 'rich') {
      // Formatted text (a signature pasted from Gmail keeps its bold, colours and links), allow-listed before it is kept.
      const clean = typeof value === 'string' ? safeHtml(value, 30000).trim() : '';
      if (clean.length > 20000) throw new HttpError(400, 'invalid_connection', 'That signature is too long.');
      settings[key] = clean;
    } else if (kind === 'text') {
      // A few lines of plain text (a signature); line endings are made the same everywhere.
      const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
      if (text.length > 1000) throw new HttpError(400, 'invalid_connection', 'That can be up to 1,000 characters.');
      settings[key] = text;
    } else if (kind === 'sheet') {
      // The link from the browser's address bar; only a Google Sheets address is kept.
      const link = typeof value === 'string' ? value.trim() : '';
      if (link.length > 300 || (link && !/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]{20,100}(?:[/?#]|$)/.test(link))) throw new HttpError(400, 'invalid_connection', 'Paste the link to the Google Sheet (it starts with https://docs.google.com/spreadsheets/d/).');
      settings[key] = link;
    } else {
      const path = typeof value === 'string' ? value.trim() : '';
      if (path.length > 300 || (path && !path.startsWith('/'))) throw new HttpError(400, 'invalid_connection', 'A folder starts with / and is at most 300 characters.');
      settings[key] = path;
    }
  }
  const person = p.personal ? ctx.userId : null;
  // Update first, insert when there is no row yet; row-level security scopes both to this company (and person).
  // The categories QuickBooks' sync keeps on the connection (src/services/quickbooks.js) are not a screen choice, so
  // saving the choices keeps them.
  // sendFailedAt (src/services/companymail.js) is not a screen choice either: it stays until a send works or Gmail is
  // connected again, so saving does not hide a mailbox that still cannot send.
  const updated = await tx.query("UPDATE connections SET settings = $1::jsonb || jsonb_strip_nulls(jsonb_build_object('categories', settings->'categories', 'sendFailedAt', settings->'sendFailedAt')), updated_at = now() WHERE provider = $2 AND user_id IS NOT DISTINCT FROM $3 RETURNING id", [JSON.stringify(settings), provider, person]);
  if (updated.rows.length === 0) await tx.query('INSERT INTO connections (company_id, provider, user_id, settings) VALUES ($1, $2, $3, $4::jsonb)', [ctx.companyId, provider, person, JSON.stringify(settings)]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'connection.settings', target: p.label });
}

/** Starts the sign-in with a service. @returns the address to send the browser to */
// Google sign-ins (Drive, Calendar, Gmail) always show the account picker, so someone signed in to several Google
// accounts chooses which one to connect (owner, 2026-12-21), and always ask for consent, so Google hands back the
// refresh token Tectura needs to stay connected.
const GOOGLE_PROMPT = 'select_account consent';

export async function startConnect(sys, ctx, provider, connectors, origin) {
  const p = PROVIDERS[provider];
  if (!p) throw unknown();
  if (!mayUse(ctx, provider)) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
  const app = connectors.app(provider);
  if (!app) throw new HttpError(409, 'connection_unavailable', `${p.label} cannot be connected yet.`);
  const state = b64(crypto.getRandomValues(new Uint8Array(24))).replace(/[^A-Za-z0-9]/g, '');
  await sys.query('DELETE FROM connection_states WHERE expires_at < now()');
  // PKCE: a one-time secret kept (sealed) with the state; only its SHA-256, as
  // base64url, travels in the address. Services that require it (Monday.com)
  // get the secret back when the code is exchanged; the others ignore it.
  const verifier = b64(crypto.getRandomValues(new Uint8Array(48))).replace(/[^A-Za-z0-9]/g, '');
  const challenge = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await sys.query(`INSERT INTO connection_states (state_hash, company_id, user_id, provider, verifier_cipher, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '${STATE_MINUTES} minutes')`, [await sha256(state), ctx.companyId, ctx.userId, provider, await connectors.seal(verifier)]);
  return app.authorize(state, `${origin}/api/connections/callback`, challenge);
}

/**
 * The service sent the person back. The state must be one this same signed-in
 * person started within the last ten minutes; it works once.
 * @returns the provider, to show its screen again
 */
export async function finishConnect(withSys, userId, { state, code, ...query }, connectors, origin) {
  // The state is used up in its own transaction, so a refused attempt cannot be retried with it.
  const stateHash = await sha256(String(state ?? ''));
  const found = (await withSys((sys) => sys.query('DELETE FROM connection_states WHERE state_hash = $1 AND expires_at > now() RETURNING company_id, user_id, provider, verifier_cipher', [stateHash]))).rows[0];
  if (!found || found.user_id !== userId || !code) throw new HttpError(400, 'connection_failed', 'That sign-in could not be completed. Try again.');
  // Still a member with the right to do this: roles can change in ten minutes.
  const p = PROVIDERS[found.provider];
  const allowed = (await withSys((sys) => sys.query(
    `SELECT 1 FROM memberships WHERE company_id = $1 AND user_id = $2 AND status = 'active' AND role::text = ANY($3)`,
    [found.company_id, userId, p.personal ? ['owner', 'office', 'pm'] : ['owner', 'office']],
  ))).rows.length;
  if (!allowed) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
  const app = connectors.app(found.provider);
  if (!app) throw new HttpError(409, 'connection_unavailable', `${p.label} cannot be connected yet.`);
  const verifier = found.verifier_cipher ? await connectors.open(found.verifier_cipher) : '';
  const { tokens, accountLabel } = await app.exchange(String(code), `${origin}/api/connections/callback`, { ...query, verifier });
  const person = p.personal ? userId : null;
  const cipher = await connectors.seal(tokens);
  const label = String(accountLabel).slice(0, 200);
  await withSys(async (sys) => {
  const updated = await sys.query(
    "UPDATE connections SET token_cipher = $1, account_label = $2, connected_by = $3, connected_at = now(), updated_at = now(), settings = settings - 'sendFailedAt' WHERE company_id = $4 AND provider = $5 AND user_id IS NOT DISTINCT FROM $6 RETURNING id",
    [cipher, label, userId, found.company_id, found.provider, person],
  );
  if (updated.rows.length === 0) {
    await sys.query('INSERT INTO connections (company_id, provider, user_id, token_cipher, account_label, connected_by, connected_at) VALUES ($1, $2, $3, $4, $5, $6, now())', [found.company_id, found.provider, person, cipher, label, userId]);
  }
  await recordAudit(sys, { companyId: found.company_id, actorUserId: userId, action: 'connection.connected', target: `${p.label}: ${label}`.slice(0, 200) });
  });
  return found.provider;
}

/** Forgets the tokens (the choices on the screen are kept) and tells the service, best effort. */
/**
 * A member who is deactivated loses their Gmail connection to the company (security follow-up, owner 2026-12-13): the
 * sealed token is cleared, the Mail section's index of that mailbox is removed, and the token is revoked at Google, so
 * nothing keeps reading their mail for a company they no longer belong to. Runs as the system after the change is
 * saved; returns the revoke step to run after the transaction (or null when they had no Gmail connected).
 */
export async function dropMemberMail(sys, { companyId, userId, actorUserId }, connectors) {
  const { rows } = await sys.query(
    `UPDATE connections c SET token_cipher = NULL, account_label = NULL, connected_by = NULL, connected_at = NULL, updated_at = now()
       FROM (SELECT id, token_cipher FROM connections WHERE company_id = $1 AND provider = 'gmail' AND user_id = $2 AND connected_at IS NOT NULL FOR UPDATE) old
      WHERE c.id = old.id RETURNING old.token_cipher`,
    [companyId, userId],
  );
  // Their Google Calendar connection goes too (src/services/gcal.js), revoked with the mailbox.
  const cal = (await sys.query(
    `UPDATE connections c SET token_cipher = NULL, account_label = NULL, connected_by = NULL, connected_at = NULL, updated_at = now()
       FROM (SELECT id, token_cipher FROM connections WHERE company_id = $1 AND provider = 'gcal' AND user_id = $2 AND connected_at IS NOT NULL FOR UPDATE) old
      WHERE c.id = old.id RETURNING old.token_cipher`,
    [companyId, userId],
  )).rows[0];
  const revokeCal = async () => {
    const app = cal && connectors.app('gcal');
    if (app?.revoke) await app.revoke(await connectors.open(cal.token_cipher)).catch(() => {});
  };
  if (cal) await recordAudit(sys, { companyId, actorUserId, action: 'connection.disconnected', target: 'Google Calendar (member deactivated)' });
  if (rows.length === 0) return cal ? revokeCal : null;
  await sys.query('DELETE FROM mail_threads WHERE company_id = $1 AND user_id = $2', [companyId, userId]);
  await sys.query('DELETE FROM mail_sync WHERE company_id = $1 AND user_id = $2', [companyId, userId]);
  await recordAudit(sys, { companyId, actorUserId, action: 'connection.disconnected', target: 'Gmail (member deactivated)' });
  return async () => {
    const app = connectors.app('gmail');
    if (app?.revoke) await app.revoke(await connectors.open(rows[0].token_cipher)).catch(() => {});
    await revokeCal();
  };
}

export async function disconnect(sys, ctx, provider, connectors) {
  const p = PROVIDERS[provider];
  if (!p) throw unknown();
  if (!mayUse(ctx, provider)) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
  // The system path has no row-level security, so the company and person are named here.
  const { rows } = await sys.query(
    `UPDATE connections c SET token_cipher = NULL, account_label = NULL, connected_by = NULL, connected_at = NULL, updated_at = now()
       FROM (SELECT id, token_cipher FROM connections WHERE company_id = $1 AND provider = $2 AND user_id IS NOT DISTINCT FROM $3 AND connected_at IS NOT NULL FOR UPDATE) old
      WHERE c.id = old.id RETURNING old.token_cipher`,
    [ctx.companyId, provider, p.personal ? ctx.userId : null],
  );
  if (rows.length === 0) throw new HttpError(409, 'not_connected', `${p.label} is not connected.`);
  // The Mail section's index of this mailbox (0040) goes with the connection.
  if (provider === 'gmail') {
    await sys.query('DELETE FROM mail_threads WHERE company_id = $1 AND user_id = $2', [ctx.companyId, ctx.userId]);
    await sys.query('DELETE FROM mail_sync WHERE company_id = $1 AND user_id = $2', [ctx.companyId, ctx.userId]);
  }
  await recordAudit(sys, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'connection.disconnected', target: p.label });
  return async () => {
    const app = connectors.app(provider);
    if (app?.revoke) await app.revoke(await connectors.open(rows[0].token_cipher)).catch(() => {});
  };
}
