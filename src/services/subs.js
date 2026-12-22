// src/services/subs.js
// The company's subcontractors: name, trades, contact, license, insurance (COI) expiry, preferred, and the history
// worked out from past bids: how many bids they sent and won, on how many jobs, and their change-order rate.
// Serves Team > Subcontractors and the invite sheet of a job's Bids tab (public/app.js) through /api/subs*
// (src/app.js); reads and writes subs, and reads bid_invites, subcontracts and subcontract_changes
// (db/migrations/0055_subcontractor_bids.sql). src/services/bids.js uses the history to compare bids.
//
// Business rule (owner, 2026-12-09): a sub's past change orders count toward the recommended award. The rate is
// the sum of a sub's subcontract change orders over the sum of their subcontracts; a sub with no subcontracts yet
// is counted at DEFAULT_CO_RATE (3%), so a newcomer is neither favoured nor punished much.
//
// Money: financials.view to read, financials.edit to change (the routes check, and row-level security again).

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

export const DEFAULT_CO_RATE = 0.03;
const invalid = (message) => new HttpError(400, 'invalid_sub', message);
const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const COLUMNS = `s.id, s.name, s.trades, s.contact_name AS "contactName", s.email, s.phone, s.license, to_char(s.coi_expires, 'YYYY-MM-DD') AS "coiExpires",
  s.preferred, s.notes, s.archived, s.sms_ok AS "smsOk",
  (SELECT count(*)::int FROM bid_invites i WHERE i.sub_id = s.id AND i.submitted_at IS NOT NULL) AS "bidsIn",
  (SELECT count(DISTINCT c.package_id)::int FROM subcontracts c WHERE c.sub_id = s.id) AS "bidsWon",
  (SELECT count(DISTINCT c.project_id)::int FROM subcontracts c WHERE c.sub_id = s.id) AS jobs,
  (SELECT COALESCE(sum(c.amount_cents), 0)::float8 FROM subcontracts c WHERE c.sub_id = s.id) AS "subcontractCents",
  (SELECT COALESCE(sum(x.amount_cents), 0)::float8 FROM subcontract_changes x JOIN subcontracts c ON c.id = x.subcontract_id WHERE c.sub_id = s.id) AS "changeCents",
  -- The Subcontractors table's Paid column (owner, 2026-12-22): all cash paid on the sub's subcontracts (0074). Cents.
  (SELECT COALESCE(sum(y.amount_cents), 0)::float8 FROM subcontract_payments y JOIN subcontracts c ON c.id = y.subcontract_id WHERE c.sub_id = s.id) AS "paidCents"`;

/** A sub's change-order rate (0.021 = 2.1%), or the default for a sub with no subcontracts yet. */
export const coRate = (s) => (s.subcontractCents > 0 ? s.changeCents / s.subcontractCents : DEFAULT_CO_RATE);
const shape = (s) => ({ ...s, coRate: coRate(s), coHistory: s.subcontractCents > 0 });

/** The company's subs, preferred first, then by name; archived ones only when asked. */
export async function listSubs(tx, { archived = false } = {}) {
  return (await tx.query(`SELECT ${COLUMNS} FROM subs s WHERE s.archived = $1 ORDER BY s.preferred DESC, lower(s.name)`, [archived])).rows.map(shape);
}

export async function getSub(tx, id) {
  const s = (await tx.query(`SELECT ${COLUMNS} FROM subs s WHERE s.id = $1`, [id])).rows[0];
  if (!s) throw new HttpError(404, 'sub_not_found');
  return shape(s);
}

function readSub(input) {
  const s = {
    name: text(input?.name, 120),
    trades: [...new Set((Array.isArray(input?.trades) ? input.trades : []).map((t) => text(t, 40)).filter(Boolean))],
    contactName: text(input?.contactName, 120),
    email: text(input?.email, 254).toLowerCase(),
    phone: text(input?.phone, 40),
    license: text(input?.license, 60),
    coiExpires: input?.coiExpires || null,
    preferred: input?.preferred === true,
    // Text alerts (0077): the sub agreed to take the team's texts at the phone above.
    smsOk: input?.smsOk === true,
    notes: typeof input?.notes === 'string' ? input.notes.trim().slice(0, 1000) : '',
  };
  if (!s.name) throw invalid('Enter the company name.');
  if (s.trades.length > 10) throw invalid('A sub can have up to 10 trades.');
  if (s.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email)) throw invalid('Enter a valid email, like name@example.com.');
  if (s.coiExpires !== null && !/^\d{4}-\d{2}-\d{2}$/.test(s.coiExpires)) throw invalid('Enter a valid insurance expiry date.');
  return s;
}

const duplicate = (err) => {
  if (err?.code === '23505') throw new HttpError(409, 'sub_exists', 'There is already a subcontractor with that name.');
  throw err;
};

export async function createSub(tx, ctx, input) {
  const s = readSub(input);
  const id = (await tx.query(
    `INSERT INTO subs (company_id, name, trades, contact_name, email, phone, license, coi_expires, preferred, notes, sms_ok) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [ctx.companyId, s.name, s.trades, s.contactName, s.email, s.phone, s.license, s.coiExpires, s.preferred, s.notes, s.smsOk],
  ).catch(duplicate)).rows[0].id;
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'sub.created', target: s.name });
  return getSub(tx, id);
}

export async function updateSub(tx, ctx, id, input) {
  const s = readSub(input);
  const saved = await tx.query(
    `UPDATE subs SET name = $1, trades = $2, contact_name = $3, email = $4, phone = $5, license = $6, coi_expires = $7, preferred = $8, notes = $9, sms_ok = $11 WHERE id = $10 RETURNING id`,
    [s.name, s.trades, s.contactName, s.email, s.phone, s.license, s.coiExpires, s.preferred, s.notes, id, s.smsOk],
  ).catch(duplicate);
  if (saved.rows.length === 0) throw new HttpError(404, 'sub_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'sub.updated', target: s.name });
  return getSub(tx, id);
}

/** Archives or brings back a sub. A sub is never deleted: past bids and subcontracts keep pointing at it. */
export async function archiveSub(tx, ctx, id, archived) {
  const saved = await tx.query('UPDATE subs SET archived = $1 WHERE id = $2 RETURNING name', [archived === true, id]);
  if (saved.rows.length === 0) throw new HttpError(404, 'sub_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: archived ? 'sub.archived' : 'sub.restored', target: saved.rows[0].name });
}
