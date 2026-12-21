// src/services/subpay.js
// What each subcontractor is owed and has been paid (owner, 2026-12-21: "add subcontractor cost and payments").
// A subcontract comes from a bid award (src/services/bids.js) or is added here directly with its trade, scope and
// amount. Payments to the sub are recorded against it, with retainage held back if the subcontract keeps some.
//
// Screens (public/app.js): the job's Money tab "Subcontracts" card, the subcontract's own page
// (#/jobs/<job>/subs/<subcontract>) and a sub's page (#/subs/<sub>, Payments). Routes in src/app.js:
// GET/POST /api/projects/:id/subcontracts, GET/PATCH/DELETE /api/subcontracts/:id, POST
// /api/subcontracts/:id/payments, DELETE /api/subcontract-payments/:id, GET /api/subs/:id/payments.
// Reads/writes subcontracts, subcontract_payments; reads subcontract_changes, subs, projects, checks, documents.
// Schema and rules: db/migrations/0074_sub_payments.sql. Job costs count the payments (src/services/ledger.js).
//
// Money (all cents):
//   total      = subcontract amount + change orders
//   paid       = every payment's cash, retainage releases included
//   held       = retainage held back on payments - retainage released
//   left       = total - paid (what is still to be paid, held retainage included)
// Money people only: financials.view to read, financials.edit to change (the routes check, and row-level security).

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

const invalid = (message) => new HttpError(400, 'invalid_subcontract', message);
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CENTS = 100_000_000_000;
const METHODS = ['check', 'ach', 'card', 'cash', 'other'];

// One subcontract with its money worked out. A direct subcontract has no bid package: its trade is typed in.
const SUMMARY = `SELECT c.id, c.project_id AS "projectId", p.name AS "jobName", c.sub_id AS "subId", s.name AS "subName",
       COALESCE(NULLIF(c.trade, ''), b.trade, 'Subcontract') AS trade, c.scope_text AS scope, c.package_id AS "packageId",
       c.amount_cents::float8 AS "amountCents", c.retainage_pct::float8 AS "retainagePct", d.status AS "documentStatus",
       to_char(c.created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "createdOn",
       (SELECT COALESCE(sum(x.amount_cents), 0)::float8 FROM subcontract_changes x WHERE x.subcontract_id = c.id) AS "changeCents",
       (SELECT COALESCE(sum(y.amount_cents), 0)::float8 FROM subcontract_payments y WHERE y.subcontract_id = c.id) AS "paidCents",
       (SELECT COALESCE(sum(CASE WHEN y.release THEN -y.amount_cents ELSE y.retainage_cents END), 0)::float8 FROM subcontract_payments y WHERE y.subcontract_id = c.id) AS "heldCents"
  FROM subcontracts c JOIN subs s ON s.id = c.sub_id JOIN projects p ON p.id = c.project_id
  LEFT JOIN bid_packages b ON b.id = c.package_id LEFT JOIN documents d ON d.id = c.document_id`;

const shape = (c) => ({ ...c, totalCents: c.amountCents + c.changeCents, leftCents: c.amountCents + c.changeCents - c.paidCents });

async function need(tx, id) {
  if (!UUID.test(String(id))) throw new HttpError(404, 'subcontract_not_found');
  const c = (await tx.query(`${SUMMARY} WHERE c.id = $1`, [id])).rows[0];
  if (!c) throw new HttpError(404, 'subcontract_not_found');
  return shape(c);
}

/** The job's subcontracts, biggest first, with what is paid and left. */
export async function jobSubcontracts(tx, projectId) {
  const list = (await tx.query(`${SUMMARY} WHERE c.project_id = $1 ORDER BY c.amount_cents DESC, c.created_at`, [projectId])).rows.map(shape);
  // Each payment comes along so the job's Subcontracts card can show one line per payment, like the Costs card.
  const pays = (await tx.query(
    `SELECT y.id, y.subcontract_id AS "subcontractId", to_char(y.paid_on, 'YYYY-MM-DD') AS "paidOn", y.amount_cents::float8 AS "amountCents",
            y.retainage_cents::float8 AS "retainageCents", y.release, y.method, y.reference
       FROM subcontract_payments y JOIN subcontracts c ON c.id = y.subcontract_id
      WHERE c.project_id = $1 ORDER BY y.paid_on DESC, y.created_at DESC`,
    [projectId],
  )).rows;
  return list.map((c) => ({ ...c, payments: pays.filter((y) => y.subcontractId === c.id) }));
}

/** A sub's subcontracts on every job, newest first: the sub's Payments tab. */
export async function subSubcontracts(tx, subId) {
  if (!UUID.test(String(subId))) throw new HttpError(404, 'sub_not_found');
  return (await tx.query(`${SUMMARY} WHERE c.sub_id = $1 ORDER BY c.created_at DESC`, [subId])).rows.map(shape);
}

/** One subcontract's page: its money, change orders, payments, and the job's register checks that could be one. */
export async function getSubcontract(tx, id) {
  const c = await need(tx, id);
  const changes = (await tx.query(`SELECT id, title, amount_cents::float8 AS "amountCents", to_char(change_date, 'YYYY-MM-DD') AS "changeDate" FROM subcontract_changes WHERE subcontract_id = $1 ORDER BY change_date NULLS LAST, created_at`, [id])).rows;
  const payments = (await tx.query(
    `SELECT id, to_char(paid_on, 'YYYY-MM-DD') AS "paidOn", amount_cents::float8 AS "amountCents", retainage_cents::float8 AS "retainageCents", release, method, reference, note
       FROM subcontract_payments WHERE subcontract_id = $1 ORDER BY paid_on DESC, created_at DESC`,
    [id],
  )).rows;
  // Checks written on this job in the register, the sub's own name first, so a payment can be filled in from one.
  // Checks that already match a payment here (same amount, within 5 days) are left out.
  const checks = (await tx.query(
    `SELECT k.id, to_char(k.check_date, 'YYYY-MM-DD') AS date, k.check_number AS "checkNumber", k.payee, k.amount_cents::float8 AS "amountCents"
       FROM checks k
      WHERE k.project_id = $1 AND k.voided_on IS NULL
        AND NOT EXISTS (SELECT 1 FROM subcontract_payments y JOIN subcontracts sc ON sc.id = y.subcontract_id
                         WHERE sc.project_id = k.project_id AND y.amount_cents = k.amount_cents AND abs(y.paid_on - k.check_date) <= 5)
      ORDER BY (lower(k.payee) LIKE (lower(split_part($2, ' ', 1)) || '%')) DESC, k.check_date DESC LIMIT 20`,
    [c.projectId, c.subName],
  )).rows;
  return { ...c, changes, payments, checks };
}

function retainageOf(value) {
  const pct = value === undefined || value === null || value === '' ? 0 : Number(value);
  if (!Number.isFinite(pct) || pct < 0 || pct > 50) throw invalid('Retainage is a percentage from 0 to 50.');
  return Math.round(pct * 100) / 100;
}

/** A subcontract added without a bid: the sub, the trade, the scope and the amount. */
export async function addSubcontract(tx, ctx, projectId, input) {
  const subId = input?.subId;
  if (!UUID.test(String(subId ?? ''))) throw invalid('Choose the subcontractor.');
  const sub = (await tx.query('SELECT name FROM subs WHERE id = $1 AND NOT archived', [subId])).rows[0];
  if (!sub) throw invalid('That subcontractor no longer exists.');
  const trade = text(input?.trade, 80);
  if (!trade) throw invalid('Enter the trade, for example Electrical.');
  const amount = input?.amountCents;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_CENTS) throw invalid('Enter the subcontract amount.');
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  const row = (await tx.query(
    `INSERT INTO subcontracts (company_id, project_id, sub_id, item_keys, amount_cents, trade, scope_text, retainage_pct, created_by)
     VALUES ($1, $2, $3, '{}', $4, $5, $6, $7, $8) RETURNING id`,
    [ctx.companyId, projectId, subId, amount, trade, text(input?.scope, 4000), retainageOf(input?.retainagePct), ctx.userId],
  )).rows[0];
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'subcontract.added', target: `${job.name}: ${sub.name} ${trade}`.slice(0, 200) });
  return need(tx, row.id);
}

/**
 * Changes a subcontract: retainage always; trade, scope and amount only on one added directly that is not signed
 * (an awarded one's amount comes from the bid, and a signed one changes by change order).
 */
export async function updateSubcontract(tx, ctx, id, input) {
  const c = await need(tx, id);
  const sets = [];
  const values = [id];
  const set = (column, value) => { values.push(value); sets.push(`${column} = $${values.length}`); };
  if (input?.retainagePct !== undefined) set('retainage_pct', retainageOf(input.retainagePct));
  const editsTerms = ['trade', 'scope', 'amountCents'].some((k) => input?.[k] !== undefined);
  if (editsTerms) {
    if (c.packageId) throw invalid('An awarded subcontract changes by change order.');
    if (c.documentStatus === 'signed') throw invalid('This subcontract is signed: add a change order instead.');
    if (input.trade !== undefined) { const t = text(input.trade, 80); if (!t) throw invalid('Enter the trade.'); set('trade', t); }
    if (input.scope !== undefined) set('scope_text', text(input.scope, 4000));
    if (input.amountCents !== undefined) {
      if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 0 || input.amountCents > MAX_CENTS) throw invalid('Enter the subcontract amount.');
      set('amount_cents', input.amountCents);
    }
  }
  if (sets.length) {
    await tx.query(`UPDATE subcontracts SET ${sets.join(', ')} WHERE id = $1`, values);
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'subcontract.updated', target: `${c.jobName}: ${c.subName} ${c.trade}`.slice(0, 200) });
  }
  return need(tx, id);
}

/** Removes a subcontract added by mistake: only one added directly, not signed, with no payments. */
export async function deleteSubcontract(tx, ctx, id) {
  const c = await need(tx, id);
  if (c.packageId) throw invalid('An awarded subcontract stays with its bid.');
  if (c.documentStatus === 'signed' || c.paidCents > 0) throw invalid('This subcontract has payments or is signed, so it stays.');
  await tx.query('DELETE FROM subcontracts WHERE id = $1', [id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'subcontract.removed', target: `${c.jobName}: ${c.subName} ${c.trade}`.slice(0, 200) });
}

/**
 * A payment to the sub. retainageCents is what was held back from it (filled in by the screen from the
 * subcontract's percentage, changeable); release pays out held retainage and cannot be more than is held.
 */
export async function addPayment(tx, ctx, id, input) {
  const c = await need(tx, id);
  const paidOn = input?.paidOn;
  if (!DAY.test(String(paidOn ?? ''))) throw invalid('Enter the date it was paid.');
  const amount = input?.amountCents;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_CENTS) throw invalid('Enter the amount paid.');
  const release = input?.release === true;
  const held = release ? 0 : input?.retainageCents ?? 0;
  if (!Number.isSafeInteger(held) || held < 0 || held > MAX_CENTS) throw invalid('Enter the retainage held back.');
  if (release && amount > c.heldCents) throw invalid(`Only ${(c.heldCents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })} of retainage is held.`);
  const method = METHODS.includes(input?.method) ? input.method : 'check';
  const row = (await tx.query(
    `INSERT INTO subcontract_payments (company_id, subcontract_id, paid_on, amount_cents, retainage_cents, release, method, reference, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [ctx.companyId, id, paidOn, amount, held, release, method, text(input?.reference, 40), text(input?.note, 300), ctx.userId],
  )).rows[0];
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: release ? 'subcontract.retainage_released' : 'subcontract.paid', target: `${c.jobName}: ${c.subName} ${(amount / 100).toFixed(2)}`.slice(0, 200) });
  return { id: row.id, subcontract: await need(tx, id) };
}

/** Takes a payment off (typed by mistake). */
export async function deletePayment(tx, ctx, paymentId) {
  if (!UUID.test(String(paymentId))) throw new HttpError(404, 'payment_not_found');
  const gone = (await tx.query('DELETE FROM subcontract_payments WHERE id = $1 RETURNING subcontract_id AS "subcontractId", amount_cents::float8 AS "amountCents"', [paymentId])).rows[0];
  if (!gone) throw new HttpError(404, 'payment_not_found');
  const c = await need(tx, gone.subcontractId);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'subcontract.payment_removed', target: `${c.jobName}: ${c.subName} ${(gone.amountCents / 100).toFixed(2)}`.slice(0, 200) });
  return c;
}
