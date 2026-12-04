// src/services/project-money.js
// Contract amount and payment status for a job. Serves
// /api/projects/:id/money and /api/project-money in src/app.js; shown in the
// Money card on the job screen and as a chip on the board (public/app.js).
// Reads/writes: project_money, status_options (payment labels, read only),
// projects (existence check), audit_log. Schema: 0008_project_money.sql.
//
// Business rules:
//   * Money is owner-only by default. Seeing it needs financials.view and
//     changing it needs financials.edit; an owner can grant either to one
//     person. The API checks this and row-level security checks it again.
//   * Amounts are whole US cents everywhere on the server. The screens
//     convert to and from dollars.
//   * "No amount entered" (null) is not the same as a $0 contract.
//   * Every change is written to the audit log, without the amount itself:
//     the log records that money changed and who changed it.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// $1 billion in cents; matches the CHECK in 0008_project_money.sql.
const MAX_CENTS = 100_000_000_000;

const COLUMNS = `project_id AS "projectId", contract_amount_cents::float8 AS "contractAmountCents", payment_status_id AS "paymentStatusId"`;
const EMPTY = { contractAmountCents: null, paymentStatusId: null };

/** Money for every job the caller can see, for the board. */
export async function listMoney(tx) {
  return (await tx.query(`SELECT ${COLUMNS} FROM project_money`)).rows;
}

/** Money for one job. A job with nothing entered yet returns empty values. */
export async function getMoney(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) {
    throw new HttpError(404, 'project_not_found');
  }
  const row = (await tx.query(`SELECT ${COLUMNS} FROM project_money WHERE project_id = $1`, [projectId])).rows[0];
  return row ?? { projectId, ...EMPTY };
}

/** Sets both values at once; the Money card always sends both. */
export async function setMoney(tx, ctx, projectId, { contractAmountCents, paymentStatusId }) {
  const cents = contractAmountCents ?? null;
  if (cents !== null && (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_CENTS)) {
    throw new HttpError(400, 'invalid_amount', 'Enter the contract amount as a number, for example 125000 or 125000.50.');
  }
  const status = paymentStatusId || null;
  if (status !== null) {
    // Looked up inside the company's transaction: another company's label is
    // simply not found, and a phase label is not a payment label.
    const found = UUID.test(String(status))
      ? (await tx.query("SELECT 1 FROM status_options WHERE id = $1 AND kind = 'payment'", [status])).rows.length
      : 0;
    if (!found) throw new HttpError(400, 'invalid_payment_status', 'Choose a payment status from the list.');
  }
  const project = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!project) throw new HttpError(404, 'project_not_found');
  const { rows } = await tx.query(
    `INSERT INTO project_money (project_id, company_id, contract_amount_cents, payment_status_id, updated_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (project_id) DO UPDATE SET
       contract_amount_cents = EXCLUDED.contract_amount_cents, payment_status_id = EXCLUDED.payment_status_id,
       updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING ${COLUMNS}`,
    [projectId, ctx.companyId, cents, status, ctx.userId],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'project.money_updated', target: project.name });
  return rows[0];
}
