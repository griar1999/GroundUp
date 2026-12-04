// src/services/settings.js
// Per-company board labels (board groups, phases, job types, payment
// milestones, signature and delivery statuses, starter schedule steps). Serves /api/settings/statuses in src/app.js.
// Reads/writes: status_options, audit_log.
//
// Everyone in the company can read the labels (the board needs them). Owner and
// office can change them; row-level security enforces the same rule.

import { HttpError, isUniqueViolation } from '../errors.js';
import { recordAudit } from './audit.js';

export const STATUS_KINDS = ['phase', 'payment', 'signature', 'delivery', 'group', 'type', 'step'];
const COLOR = /^#[0-9a-fA-F]{6}$/;

function cleanLabel(label) {
  const value = String(label ?? '').trim();
  if (value.length < 1 || value.length > 60) throw new HttpError(400, 'invalid_label', 'Label must be 1 to 60 characters.');
  return value;
}

export async function listStatusOptions(tx) {
  const { rows } = await tx.query(
    `SELECT id, kind, label, color, sort_order AS "sortOrder", is_closed AS "isClosed"
       FROM status_options ORDER BY kind, sort_order, label`,
  );
  return rows;
}

export async function createStatusOption(tx, ctx, { kind, label, color = '#9aa0a6', isClosed = false }) {
  if (!STATUS_KINDS.includes(kind)) throw new HttpError(400, 'invalid_kind');
  if (!COLOR.test(color)) throw new HttpError(400, 'invalid_color');
  const clean = cleanLabel(label);
  try {
    // New labels go to the end of their list.
    const { rows } = await tx.query(
      `INSERT INTO status_options (company_id, kind, label, color, is_closed, sort_order)
       VALUES ($1, $2, $3, $4, $5,
               (SELECT COALESCE(max(sort_order), -1) + 1 FROM status_options WHERE kind = $2))
       RETURNING id, kind, label, color, sort_order AS "sortOrder", is_closed AS "isClosed"`,
      [ctx.companyId, kind, clean, color, Boolean(isClosed)],
    );
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'status.created', target: `${kind}:${clean}` });
    return rows[0];
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'label_exists', 'That label already exists.');
    throw err;
  }
}

export async function updateStatusOption(tx, ctx, id, { label, color, sortOrder, isClosed }) {
  if (color !== undefined && !COLOR.test(color)) throw new HttpError(400, 'invalid_color');
  if (sortOrder !== undefined && !Number.isInteger(sortOrder)) throw new HttpError(400, 'invalid_sort_order');
  const clean = label === undefined ? null : cleanLabel(label);
  try {
    const { rows } = await tx.query(
      `UPDATE status_options SET
          label = COALESCE($2, label), color = COALESCE($3, color),
          sort_order = COALESCE($4, sort_order), is_closed = COALESCE($5, is_closed)
        WHERE id = $1
        RETURNING id, kind, label, color, sort_order AS "sortOrder", is_closed AS "isClosed"`,
      [id, clean, color ?? null, sortOrder ?? null, isClosed === undefined ? null : Boolean(isClosed)],
    );
    if (rows.length === 0) throw new HttpError(404, 'status_not_found');
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'status.updated', target: `${rows[0].kind}:${rows[0].label}` });
    return rows[0];
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'label_exists', 'That label already exists.');
    throw err;
  }
}

export async function deleteStatusOption(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM status_options WHERE id = $1 RETURNING kind, label', [id]);
  if (rows.length === 0) throw new HttpError(404, 'status_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'status.deleted', target: `${rows[0].kind}:${rows[0].label}` });
}
