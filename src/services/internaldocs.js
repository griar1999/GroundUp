// src/services/internaldocs.js
// Settings → Internal documents (owner, 2026-12-22): the company's own papers — W-4, W-9, insurance certificates,
// wire instructions, licences — kept once and sent to people from the paper-airplane button.
// Serves /api/internal-documents* and GET /api/public/internal-doc/:token in src/app.js; the screen is
// internalDocsScreen in public/app.js.
// Reads/writes: internal_documents, internal_document_links (0080), audit_log; reads clients, client_contacts, subs,
// coordinators, memberships/users and the sender's own mail_threads for the To box's suggestions.
//
// Rules:
//   * Only people who manage settings (owner, office) see, add, send or remove them: the routes check settings.manage
//     and row-level security checks it again.
//   * Mail goes from the sender's own connected Gmail (src/services/mail.js mailbox), one message per recipient, so
//     nobody sees who else was sent a W-4 or a certificate. At most 10 recipients a send.
//   * A secure document (wire instructions by default) is never attached: each recipient gets a link of their own that
//     works for 7 days. Wire instructions travel as a link so a forwarded or hacked inbox does not keep the account
//     numbers for good, and so an expired link cannot be reused. Only the link's SHA-256 hash is stored.

import { withSystem, withTenant } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { sniff } from './attachments.js';
import { mailbox, safeHtml } from './mail.js';
import { signature as mailSignature } from './mailbox.js';

export const KINDS = { w4: 'W-4', w9: 'W-9', insurance: 'Insurance', wire: 'Wire instructions', license: 'License', other: 'Other' };
export const LINK_DAYS = 7;
export const MAX_RECIPIENTS = 10;
// Gmail takes messages up to 25 MB, and attachments grow by a third when encoded; 15 MB keeps well inside that.
export const MAX_BYTES = 15 * 1024 * 1024;
const ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;
const COLUMNS = `id, name, kind, secure, file_name AS "fileName", mime, size_bytes AS "sizeBytes",
  to_char(created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "addedOn"`;

const invalid = (message) => new HttpError(400, 'invalid_document', message);
const notFound = () => new HttpError(404, 'document_not_found', 'That document is not there any more.');
const sha256 = async (text) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
/** Base64 of any size (String.fromCharCode on a whole file overflows the call stack). */
function base64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

export async function listDocuments(tx) {
  return (await tx.query(`SELECT ${COLUMNS} FROM internal_documents ORDER BY lower(name)`)).rows;
}

/** Keeps a new document. kind picks the label; wire instructions are secure unless the person says otherwise. */
export async function addDocument(tx, ctx, { name, kind = 'other', secure, fileName, bytes }, files) {
  const cleanKind = Object.hasOwn(KINDS, kind) ? kind : 'other';
  const file = String(fileName ?? '').trim().slice(0, 200);
  const title = String(name ?? '').trim() || file.replace(/\.[^.]+$/, '');
  if (!title || title.length > 120) throw invalid('Give the document a name of up to 120 characters.');
  if (!file) throw invalid('The file needs a name.');
  if (!bytes?.length || bytes.length > MAX_BYTES) throw invalid('Files can be up to 15 MB.');
  const mime = sniff(bytes, file, { documents: true });
  if (!mime) throw invalid('Add a PDF, a photo (JPEG or PNG), a Word file or an Excel file.');
  const id = crypto.randomUUID();
  const key = `internal-docs/${ctx.companyId}/${id}`;
  await files.put(key, bytes, mime);
  try {
    const { rows } = await tx.query(
      `INSERT INTO internal_documents (id, company_id, name, kind, secure, file_name, mime, size_bytes, storage_key, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLUMNS}`,
      [id, ctx.companyId, title, cleanKind, typeof secure === 'boolean' ? secure : cleanKind === 'wire', file, mime, bytes.length, key, ctx.userId],
    );
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'internal_document.added', target: title });
    return rows[0];
  } catch (err) {
    await files.delete(key).catch(() => {});
    throw err;
  }
}

/** Renames a document, changes its label or whether it goes as a link. */
export async function updateDocument(tx, ctx, id, { name, kind, secure }) {
  const title = name === undefined ? null : String(name).trim();
  if (title !== null && (!title || title.length > 120)) throw invalid('Give the document a name of up to 120 characters.');
  if (kind !== undefined && !Object.hasOwn(KINDS, kind)) throw invalid('Choose what kind of document it is.');
  if (secure !== undefined && typeof secure !== 'boolean') throw invalid('Secure must be on or off.');
  const { rows } = await tx.query(
    `UPDATE internal_documents SET name = COALESCE($2, name), kind = COALESCE($3, kind), secure = COALESCE($4, secure) WHERE id = $1 RETURNING ${COLUMNS}`,
    [id, title, kind ?? null, secure ?? null],
  );
  if (!rows[0]) throw notFound();
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'internal_document.updated', target: rows[0].name });
  return rows[0];
}

export async function deleteDocument(tx, ctx, id, files) {
  const { rows } = await tx.query('DELETE FROM internal_documents WHERE id = $1 RETURNING name, storage_key', [id]);
  if (!rows[0]) throw notFound();
  await files.delete(rows[0].storage_key).catch(() => {});
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'internal_document.deleted', target: rows[0].name });
}

/** The file, for the person's own look at it on the Settings screen. */
export async function documentFile(tx, id, files) {
  const row = (await tx.query('SELECT file_name, mime, storage_key FROM internal_documents WHERE id = $1', [id])).rows[0];
  if (!row) throw notFound();
  return { fileName: row.file_name, mime: row.mime, bytes: await files.get(row.storage_key) };
}

/**
 * Names and addresses for the To box, matching what was typed in a name or an address: the company's clients and
 * their contacts, subcontractors, coordinators and team, then addresses from the sender's own mail (row-level
 * security keeps mail_threads to their own rows). Up to 8, one per address.
 */
export async function recipients(tx, q) {
  const typed = String(q ?? '').trim().toLowerCase().slice(0, 100);
  if (typed.length < 1) return [];
  const like = `%${typed.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const { rows } = await tx.query(
    `WITH people(name, email, rank) AS (
       SELECT name, email, 1 FROM clients WHERE email <> '' AND archived_at IS NULL
       UNION ALL SELECT name, billing_email, 1 FROM clients WHERE billing_email <> '' AND archived_at IS NULL
       UNION ALL SELECT name, email, 1 FROM client_contacts WHERE email <> ''
       UNION ALL SELECT COALESCE(NULLIF(contact_name, ''), name), email, 1 FROM subs WHERE email <> ''
       UNION ALL SELECT name, email, 1 FROM coordinators WHERE email <> ''
       UNION ALL SELECT COALESCE(NULLIF(u.full_name, ''), u.email), u.email, 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.status = 'active'
       UNION ALL SELECT '', a, 2 FROM (SELECT DISTINCT unnest(addresses) AS a FROM mail_threads) mail
     )
     SELECT DISTINCT ON (lower(email)) name, lower(email) AS email, rank FROM people
      WHERE lower(email) LIKE $1 OR lower(name) LIKE $1
      ORDER BY lower(email), rank, name DESC`,
    [like],
  );
  // Names from Tectura first, then mail addresses; within each, those starting with what was typed come first.
  const starts = (r) => (r.name.toLowerCase().startsWith(typed) || r.email.startsWith(typed) ? 0 : 1);
  return rows.sort((a, b) => a.rank - b.rank || starts(a) - starts(b) || (a.name || a.email).localeCompare(b.name || b.email)).slice(0, 8).map(({ name, email }) => ({ name, email }));
}

/** The To box's text as checked addresses: commas (or semicolons) between them, "Name <a@b.c>" allowed. */
export function addressesOf(to) {
  const parts = (Array.isArray(to) ? to : String(to ?? '').split(/[,;]/)).map((p) => String(p).trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const address = (part.match(/<([^<>]+)>\s*$/)?.[1] ?? part).trim().toLowerCase();
    if (!ADDRESS.test(address) || address.length > 254) throw invalid(`“${part.slice(0, 80)}” is not an e-mail address.`);
    if (!out.includes(address)) out.push(address);
  }
  if (out.length === 0) throw invalid('Add at least one e-mail address.');
  if (out.length > MAX_RECIPIENTS) throw invalid(`Send to up to ${MAX_RECIPIENTS} addresses at a time.`);
  return out;
}

/**
 * Sends one document to up to 10 people from the sender's own Gmail, one message each: attached, or for a secure
 * document a 7-day link of the recipient's own. Returns how many went. A message that fails does not stop the rest.
 */
export async function sendDocument({ db, connectors, files }, ctx, id, { to, note = '' }, origin) {
  const addresses = addressesOf(to);
  const words = String(note ?? '').trim().slice(0, 2000);
  const { doc, sig } = await withTenant(db, ctx, async (tx) => ({
    doc: (await tx.query('SELECT id, name, secure, file_name, mime, storage_key FROM internal_documents WHERE id = $1', [id])).rows[0],
    sig: (await mailSignature(tx)).signature,
  }));
  if (!doc) throw notFound();
  const box = await mailbox({ db, connectors }, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Connect your Gmail first (Settings → Gmail): documents are sent from your own mailbox.');
  const attachment = doc.secure ? null : { name: doc.file_name, mime: doc.mime, base64: base64(await files.get(doc.storage_key)) };
  const subject = `${ctx.companyName}: ${doc.name}`;
  const intro = words || `Please find ${doc.name} from ${ctx.companyName}.`;
  let sent = 0;
  for (const address of addresses) {
    let link = '';
    if (doc.secure) {
      const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
      await withTenant(db, ctx, async (tx) => tx.query(
        `INSERT INTO internal_document_links (company_id, document_id, token_hash, sent_to, expires_at, created_by) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6)`,
        [ctx.companyId, doc.id, await sha256(token), address, LINK_DAYS, ctx.userId],
      ));
      link = `${origin}/api/public/internal-doc/${token}`;
    }
    const text = [intro, '', link ? `Open it here (the link works for ${LINK_DAYS} days): ${link}` : `${doc.file_name} is attached.`].join('\n');
    const html = [
      `<p>${escapeHtml(intro).replace(/\n/g, '<br>')}</p>`,
      link ? `<p><a href="${escapeHtml(link)}">Open ${escapeHtml(doc.name)}</a> (the link works for ${LINK_DAYS} days).</p>` : `<p>${escapeHtml(doc.file_name)} is attached.</p>`,
      sig ? `<div>${safeHtml(sig)}</div>` : '',
    ].join('');
    try {
      await box.app.send(box.tokens, { to: [address], subject, text, html, files: attachment ? [attachment] : [] });
      sent += 1;
    } catch (err) {
      // The kind of failure only: never the address or the document.
      console.error(`Internal document not sent: ${err?.code ?? err?.name ?? 'error'}`);
      if (sent === 0 && address === addresses[addresses.length - 1]) throw err;
    }
  }
  await withTenant(db, ctx, (tx) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'internal_document.sent', target: doc.name, detail: { recipients: addresses.length, sent, link: doc.secure } }));
  return { sent, total: addresses.length };
}

/** A secure document's link, opened by its recipient: the file while the link is in date, counted each time. */
export async function openLink(db, token, files) {
  if (!/^[0-9a-f]{64}$/.test(String(token ?? ''))) throw new HttpError(404, 'link_not_found', 'This link is not valid.');
  const hash = await sha256(token);
  const row = await withSystem(db, async (sys) => (await sys.query(
    `UPDATE internal_document_links l SET opened_count = opened_count + 1 FROM internal_documents d
      WHERE l.token_hash = $1 AND d.id = l.document_id AND l.expires_at > now()
      RETURNING d.file_name, d.mime, d.storage_key`,
    [hash],
  )).rows[0]);
  if (!row) throw new HttpError(410, 'link_expired', 'This link has expired. Ask the sender for a new one.');
  return { fileName: row.file_name, mime: row.mime, bytes: await files.get(row.storage_key) };
}
