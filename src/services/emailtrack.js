// src/services/emailtrack.js
// Email tracking (owner, 2026-12-16: "see if the email was delivered, if it was open, if the invoice or co was
// reviewed"). Serves the company mailer (src/services/companymail.js), the open image and Resend's webhook
// (src/app.js: GET /api/public/open/:id, POST /api/webhooks/resend) and the screens that show an email's trail
// (GET /api/projects/:id/email-trail, the job's Money tab and a document's page in public/app.js).
// Writes and reads email_log (0070); page views are counted on invoices and documents by their own services.
//
// Rules:
//   * Only client emails are tracked, and only when the sender asks (message.track: kind, projectId, refId, origin).
//   * Opened is a hint: a 1x1 image at the end of the email's HTML; some mail apps load images on their own.
//   * Delivered and bounced come from Resend's webhook, checked against RESEND_WEBHOOK_SECRET (Svix signature,
//     5 minutes' tolerance); an unsigned or stale call changes nothing. Mail sent from the company's own Gmail has no
//     delivery report, so it shows Sent until it is opened or viewed.
//   * Runs as the system (sending, the webhook and the image have no signed-in person), so every query names its row
//     by id, or by Resend's own id for the webhook. Nothing about the reader is kept: no IP address, no browser.

import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = new Set(['invoice', 'document', 'payment_receipt', 'reminder']);

/** A transparent 1x1 GIF, for the open image. */
export const PIXEL = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (c) => c.charCodeAt(0));

/** Notes an email about to go out. @returns the row's id, or null when it is not one to track. */
export async function start(db, companyId, message) {
  const t = message?.track;
  if (!t || !UUID.test(String(companyId ?? '')) || !KINDS.has(t.kind)) return null;
  const projectId = UUID.test(String(t.projectId ?? '')) ? t.projectId : null;
  const refId = UUID.test(String(t.refId ?? '')) ? t.refId : null;
  const { rows } = await withSystem(db, (sys) => sys.query(
    `INSERT INTO email_log (company_id, project_id, kind, ref_id, to_email, subject) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [companyId, projectId, t.kind, refId, String(message.to ?? '').trim().toLowerCase().slice(0, 254), String(message.subject ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200)],
  ));
  return rows[0].id;
}

/** The email's HTML with the open image added at its end. */
export function withPixel(html, url) {
  const img = `<img src="${url}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
  return html ? `${html}${img}` : '';
}

/** Records which way the email went and whether it was accepted. */
export async function finish(db, id, { ok, provider = '', providerId = null }) {
  if (!id) return;
  await withSystem(db, (sys) => sys.query(
    'UPDATE email_log SET failed = $2, provider = $3, provider_id = $4 WHERE id = $1',
    [id, !ok, ['resend', 'gmail'].includes(provider) ? provider : '', providerId ? String(providerId).slice(0, 200) : null],
  ));
}

/** The open image was loaded: first and last time, and how many times. */
export async function opened(db, id) {
  if (!UUID.test(String(id ?? ''))) return;
  await withSystem(db, (sys) => sys.query(
    'UPDATE email_log SET open_count = open_count + 1, first_opened_at = COALESCE(first_opened_at, now()), last_opened_at = now() WHERE id = $1',
    [id],
  ));
}

/**
 * Checks a Resend (Svix) webhook signature: HMAC-SHA256 of "<svix-id>.<svix-timestamp>.<body>" with the secret
 * (whsec_<base64>), compared with each "v1,<base64>" in svix-signature. @returns whether it is genuine and fresh.
 */
export async function genuine(secret, headers, body, now = Date.now()) {
  const id = headers.get('svix-id'); const stamp = headers.get('svix-timestamp'); const sigs = headers.get('svix-signature');
  if (!secret || !id || !stamp || !sigs) return false;
  if (!/^\d{1,12}$/.test(stamp) || Math.abs(now / 1000 - Number(stamp)) > 300) return false;
  const raw = Uint8Array.from(atob(String(secret).replace(/^whsec_/, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${stamp}.${body}`)));
  const expected = btoa(String.fromCharCode(...mac));
  return sigs.split(' ').some((part) => {
    const [version, value] = part.split(',');
    if (version !== 'v1' || !value || value.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < value.length; i++) diff |= value.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
  });
}

/** One Resend event (email.delivered, email.bounced, email.opened) applied to the email it names. */
export async function resendEvent(db, event) {
  const emailId = String(event?.data?.email_id ?? '').slice(0, 200);
  if (!emailId) return false;
  const reason = String(event?.data?.bounce?.message ?? event?.data?.bounce?.type ?? '').slice(0, 300) || null;
  const sql = {
    'email.delivered': 'UPDATE email_log SET delivered_at = COALESCE(delivered_at, now()) WHERE provider = $1 AND provider_id = $2',
    'email.bounced': 'UPDATE email_log SET bounced_at = COALESCE(bounced_at, now()), bounce_reason = COALESCE($3, bounce_reason) WHERE provider = $1 AND provider_id = $2',
    'email.opened': 'UPDATE email_log SET open_count = open_count + 1, first_opened_at = COALESCE(first_opened_at, now()), last_opened_at = now() WHERE provider = $1 AND provider_id = $2',
  }[event?.type];
  if (!sql) return false;
  await withSystem(db, (sys) => sys.query(sql, event.type === 'email.bounced' ? ['resend', emailId, reason] : ['resend', emailId]));
  return true;
}

const iso = (column) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/**
 * A job's tracked emails with what came back, and the page views of its invoices and documents, for the screens.
 * tx: the person's own transaction (row-level security: financials.view).
 * @returns {{ emails: object[], views: { [refId]: { first, last, count } } }}
 */
export async function trail(tx, projectId) {
  // The job must be one this person can see (row-level security on projects); otherwise it is not found.
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  const emails = (await tx.query(
    `SELECT id, kind, ref_id AS "refId", to_email AS "to", subject, provider, failed,
            ${iso('sent_at')} AS "sentAt", ${iso('delivered_at')} AS "deliveredAt", ${iso('bounced_at')} AS "bouncedAt", bounce_reason AS "bounceReason",
            ${iso('first_opened_at')} AS "firstOpenedAt", ${iso('last_opened_at')} AS "lastOpenedAt", open_count AS "openCount"
       FROM email_log WHERE project_id = $1 ORDER BY sent_at DESC LIMIT 200`,
    [projectId],
  )).rows;
  const views = {};
  for (const r of (await tx.query(
    `SELECT id, ${iso('first_viewed_at')} AS first, ${iso('last_viewed_at')} AS last, view_count AS count FROM invoices WHERE project_id = $1 AND view_count > 0
     UNION ALL
     SELECT id, ${iso('viewed_at')}, ${iso('last_viewed_at')}, view_count FROM documents WHERE project_id = $1 AND view_count > 0`,
    [projectId],
  )).rows) views[r.id] = { first: r.first, last: r.last, count: r.count };
  return { emails, views };
}
