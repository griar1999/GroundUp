// src/services/documents.js
// Contracts and change orders sent for electronic signature. Serves
// /api/projects/:id/documents and /api/documents/:id (signed-in staff) and
// /api/public/sign/:token (the client, no login) in src/app.js; shown in the
// Documents card on the job screen and on the signing page (public/app.js).
// Reads/writes: documents, and on signing project_money, project_payments,
// projects (signature status), status_options (read), audit_log.
// Schema: db/migrations/0011_documents.sql.
//
// Business rules:
//   * Documents carry prices, so staff need financials.view to see them and
//     financials.edit to send or cancel them; row-level security enforces it.
//   * The client signs through a private link. Only a scrambled copy of the
//     link's secret is stored, so the link is shown when it is made and a new
//     one can be made later, but an old one can never be read back.
//   * Links stop working after LINK_DAYS, and at once if the document is
//     cancelled or a new link is made.
//   * A signed document is final: it cannot be changed, cancelled or signed
//     again. Nothing is deleted.
//   * When a change order is signed its amount is added to the job's
//     contract and, if it adds money, a payment line is created for it.
//     When a contract is signed the job's signature status moves to the
//     company's "finished" signature label, if it has one.
//   * Amounts are whole US cents; a change order may be negative.
//
// Security decisions:
//   * The client's functions run outside row-level security because the
//     client belongs to no company. Each one looks the document up by the
//     link's secret first and then touches only that document's company and
//     job, taken from the row, never from the request.
//   * A wrong, expired or cancelled link always gets the same "not found",
//     so the answers reveal nothing about which documents exist.
//   * Only PDFs are accepted, checked by their first bytes, and they are
//     served back with a fixed PDF content type.

import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { randomToken, sha256Hex } from '../auth/sessions.js';
import { recordAudit, firstInWhile } from './audit.js';
import { approveEstimate } from './estimates.js';

export const LINK_DAYS = 30;
// 5 MB of PDF is about 6.7 million base64 characters.
const MAX_FILE_BASE64 = 6_700_000;
const MAX_CENTS = 100_000_000_000;
// The shape randomToken() makes: 32 random bytes as URL-safe base64.
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
// The signature pad's grid; strokes outside it are refused.
const PAD = { width: 1000, height: 300, maxPoints: 4000 };

const LIST_COLUMNS = `d.id, d.kind, d.title, d.amount_cents::float8 AS "amountCents", d.recipient_name AS "recipientName", d.recipient_email AS "recipientEmail",
  d.status, d.file_name AS "fileName", d.file_base64 IS NOT NULL AS "hasFile",
  to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "sentOn", d.expires_at AS "expiresAt",
  d.signed_at AS "signedAt", d.signed_name AS "signedName", d.viewed_at AS "viewedAt",
  d.change_request AS "changeRequest", d.change_requested_at AS "changeRequestedAt"`;

const notFound = () => new HttpError(404, 'document_not_found');
const invalid = (message) => new HttpError(400, 'invalid_document', message);

function text(value, max, message, { required = false } = {}) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if ((required && clean.length < 1) || clean.length > max) throw invalid(message);
  return clean;
}

function bytesOf(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function fingerprint(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A fresh link secret and the scrambled copy that is stored. */
async function newToken() {
  const token = randomToken();
  return { token, tokenHash: await sha256Hex(token) };
}

// --- Staff (inside the company's transaction) -------------------------------------

export async function listDocuments(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  return (await tx.query(`SELECT ${LIST_COLUMNS} FROM documents d WHERE d.project_id = $1 ORDER BY d.created_at`, [projectId])).rows;
}

/** One document with its wording and, once signed, the signing record. */
export async function getDocument(tx, id) {
  const { rows } = await tx.query(
    `SELECT ${LIST_COLUMNS}, d.project_id AS "projectId", d.body, d.file_sha256 AS "fileSha256",
            d.signature_strokes AS "signatureStrokes", d.signed_ip AS "signedIp", d.signed_user_agent AS "signedUserAgent"
       FROM documents d WHERE d.id = $1`,
    [id],
  );
  if (rows.length === 0) throw notFound();
  return rows[0];
}

/** The attached PDF as bytes, for a signed-in person who may see the document. */
export async function getDocumentFile(tx, id) {
  const row = (await tx.query('SELECT file_name, file_base64 FROM documents WHERE id = $1', [id])).rows[0];
  if (!row?.file_base64) throw notFound();
  return { fileName: row.file_name, bytes: bytesOf(row.file_base64) };
}

/**
 * Files a document on a job and makes its signing link.
 * @returns the document, plus `token`: the link's secret, given out only here.
 */
export async function createDocument(tx, ctx, projectId, input) {
  const project = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!project) throw new HttpError(404, 'project_not_found');
  // 'other' is any other signed paper (a lien release, say); signing it changes no money.
  // 'proposal' is made from the job's estimate by the estimate's own route (src/app.js), never typed.
  // 'subcontract' is made from an awarded bid (src/services/bids.js) and sent to the subcontractor to sign.
  if (!['contract', 'change_order', 'other', 'proposal', 'subcontract'].includes(input.kind)) throw invalid('Choose contract, change order or other.');
  const title = text(input.title, 120, 'Enter a title of 1 to 120 characters.', { required: true });
  const body = text(input.body, 8000, 'The description can be up to 8,000 characters.');
  const recipient = text(input.recipientName, 120, 'The client name can be up to 120 characters.');
  // Optional: where Metivo emails the signing link (src/services/email.js).
  const recipientEmail = text(input.recipientEmail, 254, 'The client email is too long.').toLowerCase();
  if (recipientEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) throw invalid('Enter a valid client email, like name@example.com.');

  let amount = null;
  // The change-order lines of the job this document is written from (0046). Each must be a change order
  // of this job that no live document covers yet; the document's amount is then their total, worked out
  // here so it can never disagree with the lines.
  let covered = [];
  if (input.kind === 'change_order' && Array.isArray(input.coverLineIds) && input.coverLineIds.length > 0) {
    const ids = [...new Set(input.coverLineIds)];
    if (ids.length > 50 || ids.some((id) => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))) throw invalid('Choose the change orders again.');
    covered = (await tx.query(
      `SELECT p.id, p.amount_cents::float8 AS cents FROM project_payments p
        WHERE p.project_id = $1 AND p.id = ANY($2::uuid[]) AND p.is_change_order
          AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = p.document_id AND d.status <> 'void')`,
      [projectId, ids],
    )).rows;
    if (covered.length !== ids.length) throw invalid('One of these change orders is already on a document. Open the form again.');
    amount = covered.reduce((sum, line) => sum + line.cents, 0);
  } else if (input.kind === 'change_order') {
    amount = input.amountCents;
    if (!Number.isSafeInteger(amount) || Math.abs(amount) > MAX_CENTS) throw invalid('Enter the change order amount as a number, for example 1500 or -250.');
  } else if (input.kind === 'proposal') {
    // The proposal's total. One proposal is live at a time: a new one cancels the job's earlier open ones.
    amount = input.amountCents;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_CENTS) throw invalid('Price the estimate before sending a proposal.');
    await tx.query(`UPDATE documents SET status = 'void', voided_at = now() WHERE project_id = $1 AND kind = 'proposal' AND status = 'sent'`, [projectId]);
  }

  let file = null;
  if (input.fileBase64 != null && input.fileBase64 !== '') {
    const data = input.fileBase64;
    if (typeof data !== 'string' || data.length > MAX_FILE_BASE64 || !BASE64.test(data)) throw invalid('The PDF must be 5 MB or smaller.');
    const bytes = bytesOf(data);
    // "%PDF-": a PDF always starts with these bytes, whatever its name says.
    if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') throw invalid('Only PDF files can be attached.');
    file = { data, name: text(input.fileName, 200, 'The file name is too long.') || 'document.pdf', sha256: await fingerprint(bytes) };
  }
  if (!file && !body) throw invalid('Attach the PDF or write what the client is agreeing to.');

  const { token, tokenHash } = await newToken();
  const { rows } = await tx.query(
    `INSERT INTO documents (company_id, project_id, kind, title, body, amount_cents, recipient_name, file_name, file_base64, file_sha256,
                            token_hash, expires_at, created_by, recipient_email)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() + make_interval(days => $12), $13, $14)
     RETURNING id`,
    [ctx.companyId, projectId, input.kind, title, body, amount, recipient, file?.name ?? '', file?.data ?? null, file?.sha256 ?? null, tokenHash, LINK_DAYS, ctx.userId, recipientEmail],
  );
  if (covered.length > 0) await tx.query('UPDATE project_payments SET document_id = $1 WHERE id = ANY($2::uuid[])', [rows[0].id, covered.map((line) => line.id)]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'document.sent', target: `${project.name}: ${title}` });
  return { ...(await getDocument(tx, rows[0].id)), token };
}

/** A new link for a document still waiting; the old link stops working. */
export async function renewLink(tx, ctx, id) {
  const { token, tokenHash } = await newToken();
  const { rows } = await tx.query(
    `UPDATE documents SET token_hash = $2, expires_at = now() + make_interval(days => $3)
      WHERE id = $1 AND status = 'sent' RETURNING title, recipient_name, recipient_email, project_id`,
    [id, tokenHash, LINK_DAYS],
  );
  if (rows.length === 0) throw await whyNot(tx, id);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'document.link_renewed', target: rows[0].title });
  // id and projectId: the new email's tracking (src/services/emailtrack.js).
  return { id, projectId: rows[0].project_id, token, title: rows[0].title, recipientName: rows[0].recipient_name, recipientEmail: rows[0].recipient_email };
}

/** Cancels a document that has not been signed. Its link stops working. */
export async function voidDocument(tx, ctx, id) {
  const { rows } = await tx.query(`UPDATE documents SET status = 'void', voided_at = now() WHERE id = $1 AND status = 'sent' RETURNING title`, [id]);
  if (rows.length === 0) throw await whyNot(tx, id);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'document.voided', target: rows[0].title });
  return getDocument(tx, id);
}

/** Why a waiting-only change matched nothing: no such document, or it is no longer waiting. */
async function whyNot(tx, id) {
  const row = (await tx.query('SELECT status FROM documents WHERE id = $1', [id])).rows[0];
  if (!row) return notFound();
  return new HttpError(409, 'document_closed', row.status === 'signed' ? 'This document is already signed and cannot be changed.' : 'This document was cancelled.');
}

// --- The client (no login; found by the link's secret) --------------------------------

/** The live document behind a link, or "not found" for anything else. */
async function byToken(tx, token, { forUpdate = false } = {}) {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw notFound();
  const { rows } = await tx.query(
    `SELECT d.*, c.name AS company_name, p.name AS project_name, CASE WHEN c.logo_mime IS NULL THEN 0 ELSE c.logo_version END AS logo_version
       FROM documents d JOIN companies c ON c.id = d.company_id JOIN projects p ON p.id = d.project_id
      WHERE d.token_hash = $1 AND d.status <> 'void' AND d.expires_at > now()${forUpdate ? ' FOR UPDATE OF d' : ''}`,
    [await sha256Hex(token)],
  );
  if (rows.length === 0) throw notFound();
  return rows[0];
}

/** What the signing page shows. Nothing here identifies other documents or jobs. */
function publicShape(d) {
  return {
    companyName: d.company_name,
    jobName: d.project_name,
    kind: d.kind,
    title: d.title,
    body: d.body,
    amountCents: d.amount_cents === null ? null : Number(d.amount_cents),
    recipientName: d.recipient_name,
    hasFile: d.file_base64 !== null,
    fileName: d.file_name,
    status: d.status,
    signedAt: d.signed_at,
    signedName: d.signed_name,
    changeRequest: d.change_request ?? null,
    // 0 = no logo; otherwise the page asks for it with the same secret link (/api/public/sign/:token/logo).
    logoVersion: Number(d.logo_version ?? 0),
  };
}

/** The company a live signing link belongs to, or null: the only way the client's browser is told whose logo to show. */
export async function companyOfToken(db, token) {
  try {
    return await withSystem(db, async (tx) => (await byToken(tx, token)).company_id);
  } catch {
    return null;
  }
}

/**
 * What the signing page shows. Each opening is counted (first, last, how many; email tracking, 0070), so the company
 * sees "Viewed" and how often. Nothing about the visitor is kept.
 */
export async function publicView(db, token) {
  return withSystem(db, async (tx) => {
    const d = await byToken(tx, token);
    await tx.query('UPDATE documents SET viewed_at = COALESCE(viewed_at, now()), last_viewed_at = now(), view_count = view_count + 1 WHERE id = $1', [d.id]);
    return publicShape(d);
  });
}

/**
 * The client asks for changes to a proposal instead of approving it. Their words are kept on the proposal, which
 * stays open (the company sends a new one, which cancels this). Only a proposal that is still waiting.
 */
export async function publicRequestChanges(db, token, { message }) {
  const words = text(message, 2000, 'Write what you would like changed, up to 2,000 characters.', { required: true });
  return withSystem(db, async (tx) => {
    const d = await byToken(tx, token, { forUpdate: true });
    if (d.kind !== 'proposal') throw notFound();
    if (d.status === 'signed') throw new HttpError(409, 'document_closed', 'This proposal is already approved.');
    await tx.query('UPDATE documents SET change_request = $2, change_requested_at = now() WHERE id = $1', [d.id, words]);
    const target = `${d.project_name}: ${d.title}`;
    // One e-mail to the sender per proposal in 15 minutes, however often the client sends (audit.firstInWhile).
    const fresh = await firstInWhile(tx, { companyId: d.company_id, action: 'document.changes_requested', target });
    await recordAudit(tx, { companyId: d.company_id, actorUserId: null, action: 'document.changes_requested', target });
    const sender = (await tx.query('SELECT u.email FROM documents x JOIN users u ON u.id = x.created_by WHERE x.id = $1', [d.id])).rows[0];
    return {
      view: publicShape({ ...d, change_request: words }),
      notify: { to: fresh ? sender?.email ?? null : null, companyId: d.company_id, title: d.title, jobName: d.project_name, message: words, projectId: d.project_id, documentId: d.id },
    };
  });
}

export async function publicFile(db, token) {
  return withSystem(db, async (tx) => {
    const d = await byToken(tx, token);
    if (!d.file_base64) throw notFound();
    return { fileName: d.file_name, bytes: bytesOf(d.file_base64) };
  });
}

function cleanStrokes(strokes) {
  const bad = invalid('Draw your signature in the box.');
  if (!Array.isArray(strokes) || strokes.length < 1 || strokes.length > 200) throw bad;
  let points = 0;
  for (const stroke of strokes) {
    if (!Array.isArray(stroke) || stroke.length < 1) throw bad;
    for (const point of stroke) {
      if (!Array.isArray(point) || point.length !== 2 || !Number.isInteger(point[0]) || !Number.isInteger(point[1])) throw bad;
      if (point[0] < 0 || point[0] > PAD.width || point[1] < 0 || point[1] > PAD.height) throw bad;
      points += 1;
    }
  }
  // A single dot is not a signature; an enormous drawing is not one either.
  if (points < 8 || points > PAD.maxPoints) throw bad;
  return strokes;
}

/**
 * Records the client's signature and applies what the document changes on
 * the job. All in one transaction with the row locked, so two taps on Sign
 * can never sign twice or add a change order's amount twice.
 * @param {{ ip: string, userAgent: string }} from  where the request came from, kept as evidence
 */
export async function publicSign(db, token, { name, strokes, agree }, from) {
  const signedName = text(name, 120, 'Type your full name.', { required: true });
  if (agree !== true) throw invalid('Tick the box to agree to sign electronically.');
  const cleanedStrokes = cleanStrokes(strokes);

  return withSystem(db, async (tx) => {
    const d = await byToken(tx, token, { forUpdate: true });
    if (d.status === 'signed') throw new HttpError(409, 'document_closed', 'This document is already signed.');
    await tx.query(
      `UPDATE documents SET status = 'signed', signed_at = now(), signed_name = $2, signature_strokes = $3::jsonb, signed_ip = $4, signed_user_agent = $5
        WHERE id = $1`,
      [d.id, signedName, JSON.stringify(cleanedStrokes), String(from.ip ?? '').slice(0, 64), String(from.userAgent ?? '').slice(0, 300)],
    );

    const amount = d.amount_cents === null ? null : Number(d.amount_cents);
    // A document written from change-order lines already on the job changes no money when it is signed:
    // each of those lines raised the contract the day it was added (0046).
    const coversLines = (await tx.query('SELECT 1 FROM project_payments WHERE document_id = $1 AND company_id = $2 LIMIT 1', [d.id, d.company_id])).rows.length > 0;
    if (d.kind === 'change_order' && amount !== null && !coversLines) {
      // Added to the contract when one is entered; a contract never goes below zero.
      await tx.query(
        `UPDATE project_money SET contract_amount_cents = GREATEST(0, contract_amount_cents + $2), updated_at = now()
          WHERE project_id = $1 AND company_id = $3 AND contract_amount_cents IS NOT NULL`,
        [d.project_id, amount, d.company_id],
      );
      if (amount > 0) {
        await tx.query(
          `INSERT INTO project_payments (company_id, project_id, title, amount_cents, sort_order)
           VALUES ($1, $2, $3, $4, (SELECT COALESCE(max(sort_order), -1) + 1 FROM project_payments WHERE project_id = $2))`,
          [d.company_id, d.project_id, d.title, amount],
        );
      }
    }
    // An approved proposal: the estimate becomes the job's budget and the job is awarded (src/services/estimates.js).
    if (d.kind === 'proposal') await approveEstimate(tx, d.company_id, d.project_id, amount);
    if (d.kind === 'contract') {
      // The company's own "finished" signature label, if it keeps one.
      await tx.query(
        `UPDATE projects SET signature_status_id = s.id, updated_at = now()
           FROM (SELECT id FROM status_options WHERE company_id = $2 AND kind = 'signature' AND is_closed ORDER BY sort_order LIMIT 1) s
          WHERE projects.id = $1 AND projects.company_id = $2`,
        [d.project_id, d.company_id],
      );
    }
    // No actor: the signer is the client, who is not a Metivo user.
    await recordAudit(tx, { companyId: d.company_id, actorUserId: null, action: 'document.signed', target: `${d.project_name}: ${d.title}`, detail: { signedName } });
    // Who to tell: the person who sent it. Kept apart from `view` so their
    // address never reaches the client's browser.
    const sender = (await tx.query('SELECT u.email FROM documents x JOIN users u ON u.id = x.created_by WHERE x.id = $1', [d.id])).rows[0];
    return {
      view: publicShape({ ...d, status: 'signed', signed_at: new Date().toISOString(), signed_name: signedName }),
      notify: { to: sender?.email ?? null, companyId: d.company_id, title: d.title, jobName: d.project_name, signedName, projectId: d.project_id, documentId: d.id },
    };
  });
}
