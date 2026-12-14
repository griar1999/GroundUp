// src/services/checks.js
// The check register: the checks a company writes, each tied to a job where
// it belongs to one. Serves /api/checks and /api/projects/:id/checks in
// src/app.js; shown on the Checks screen and in each job's Costs and Profit
// cards (public/app.js). Reads/writes: checks (0017), audit_log; reads
// projects for the job's name and number.
//
// Business rules:
//   * Checks are money: financials.view to read, financials.edit to change.
//     The API checks it and row-level security checks it again.
//   * A check may have no job (overhead, or not tagged yet). The Checks
//     screen flags those so they get assigned.
//   * Amounts are whole US cents; the date is a calendar day with no time
//     zone, in and out as "2026-12-03" so it never shifts for a reader.
//   * The fields match the spreadsheet register companies already keep:
//     Date, Check #, Amount, Category, Payable (payee), Description, Invoice, Job.

import { HttpError } from '../errors.js';
import { CHECK_STATUS_COLUMNS } from './accounting.js';
import { recordAudit } from './audit.js';
import { isCompanyExpense } from './company-expense.js';
import { addLaborSplits } from './labor-splits.js';

const MAX_CENTS = 100_000_000_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMNS = `c.id, to_char(c.check_date, 'YYYY-MM-DD') AS "checkDate", c.check_number AS "checkNumber", c.payee,
  c.amount_cents::float8 AS "amountCents", c.category, c.description, c.invoice,
  c.project_id AS "projectId", p.name AS "projectName", p.job_number AS "jobNumber",
  c.voided_on IS NOT NULL AS voided, to_char(c.voided_on, 'YYYY-MM-DD') AS "voidedOn"`;
// For a job's own list: whether QuickBooks holds the same check, so the screen counts it once.
const IN_BOOKS = () => `c.id IN (${CHECKS_ALSO_IN_BOOKS}) AS "inBooks"`;
const FROM = 'FROM checks c LEFT JOIN projects p ON p.id = c.project_id';

/**
 * The ids of register checks that QuickBooks holds as well, as a sub-query.
 * One payment, two records: the check typed into (or read into) the register,
 * and the same check booked in QuickBooks against the same job. Counting both
 * would double the cost, so every total that adds the register to QuickBooks
 * leaves these register checks out (the QuickBooks line is the one counted).
 * "The same" means: same job, same amount, QuickBooks calls it a check, and
 * the dates are within 5 days. They are paired one to one in date order, so
 * two equal checks in the register against one in QuickBooks leave one counted.
 * Row-level security applies as usual: it only ever sees this company's rows.
 */
export const CHECKS_ALSO_IN_BOOKS = `
  SELECT k.id
    FROM (SELECT id, project_id, amount_cents, check_date, row_number() OVER (PARTITION BY project_id, amount_cents ORDER BY check_date, id) AS rn
            FROM checks WHERE project_id IS NOT NULL AND voided_on IS NULL) k
    JOIN (SELECT project_id, amount_cents, txn_date, row_number() OVER (PARTITION BY project_id, amount_cents ORDER BY txn_date, qb_id) AS rn
            FROM qb_costs WHERE kind = 'check') b
      ON b.project_id = k.project_id AND b.amount_cents = k.amount_cents AND b.rn = k.rn AND abs(b.txn_date - k.check_date) <= 5`;

const invalid = (message) => new HttpError(400, 'invalid_check', message);
const notFound = () => new HttpError(404, 'check_not_found', 'This check no longer exists.');

// [API field, column, longest text allowed]; lengths match 0017.
const TEXT_FIELDS = [
  ['checkNumber', 'check_number', 20],
  ['payee', 'payee', 120],
  ['category', 'category', 80],
  ['description', 'description', 200],
  ['invoice', 'invoice', 60],
];

/** Validates the fields present; the same function serves create and partial update. */
async function clean(tx, input) {
  const out = {};
  for (const [key, column, max] of TEXT_FIELDS) {
    if (input[key] === undefined) continue;
    if (input[key] !== null && typeof input[key] !== 'string') throw invalid('Check details must be text.');
    const value = (input[key] ?? '').trim();
    if (value.length > max) throw invalid('One of the check details is too long. Shorten it and try again.');
    if (key === 'payee' && !value) throw invalid('Enter who the check was paid to.');
    out[column] = value;
  }
  // Void (0066): true marks the check void today (Pacific day), false makes it live again. A voided check stays in
  // the register for the record and counts nowhere.
  if (input.voided !== undefined) {
    if (typeof input.voided !== 'boolean') throw invalid('Void must be yes or no.');
    out.voided_on = input.voided ? new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }) : null;
  }
  if (input.checkDate !== undefined) {
    const d = input.checkDate;
    // Round-trip through Date so "2026-02-31" is refused rather than rolled over.
    if (typeof d !== 'string' || !DAY.test(d) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d) throw invalid('Enter the check date.');
    out.check_date = d;
  }
  if (input.amountCents !== undefined) {
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 0 || input.amountCents > MAX_CENTS) throw invalid('Enter the amount as a number, for example 1250 or 1250.50.');
    out.amount_cents = input.amountCents;
  }
  if (input.projectId !== undefined) {
    const id = input.projectId || null;
    // The job must be one of this company's; row-level security hides the rest.
    if (id !== null && (typeof id !== 'string' || !UUID.test(id) || (await tx.query('SELECT 1 FROM projects WHERE id = $1', [id])).rows.length === 0)) {
      throw invalid('Choose one of your jobs.');
    }
    out.project_id = id;
  }
  return out;
}

/** The register, newest first. With projectId, only that job's checks. */
export async function listChecks(tx, { projectId } = {}) {
  if (projectId) {
    if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
    return (await tx.query(`SELECT ${COLUMNS}, ${IN_BOOKS()} ${FROM} WHERE c.project_id = $1 ORDER BY c.check_date DESC, c.created_at DESC`, [projectId])).rows;
  }
  // A generous cap keeps one response a sensible size; search and the job
  // filter on the screen work within it.
  // With each check's bank status (cleared on a statement, held by QuickBooks) for the register's filters
  // (src/services/accounting.js).
  // companyExpense: filed under a company running cost (company-expense.js), so no job is expected.
  // laborSheet / splitJobs: a crew paycheck with no job whose pay the labor sheet holds by job (labor-splits.js).
  const rows = (await tx.query(`SELECT ${COLUMNS}, ${CHECK_STATUS_COLUMNS} ${FROM} ORDER BY c.check_date DESC, c.created_at DESC LIMIT 2000`)).rows
    .map((c) => ({ ...c, companyExpense: isCompanyExpense(c.category) }));
  return addLaborSplits(tx, rows);
}

async function getCheck(tx, id) {
  const row = (await tx.query(`SELECT ${COLUMNS} ${FROM} WHERE c.id = $1`, [id])).rows[0];
  if (!row) throw notFound();
  return row;
}

export async function createCheck(tx, ctx, input) {
  const fields = await clean(tx, input);
  if (!fields.payee) throw invalid('Enter who the check was paid to.');
  if (!fields.check_date) throw invalid('Enter the check date.');
  if (fields.amount_cents === undefined) throw invalid('Enter the amount as a number, for example 1250 or 1250.50.');
  const columns = ['company_id', 'created_by', ...Object.keys(fields)];
  const values = [ctx.companyId, ctx.userId, ...Object.values(fields)];
  const { rows } = await tx.query(`INSERT INTO checks (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, values);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'check.added', target: `${fields.check_number || 'Check'}: ${fields.payee}` });
  return getCheck(tx, rows[0].id);
}

export async function updateCheck(tx, ctx, id, input) {
  const fields = await clean(tx, input);
  const names = Object.keys(fields);
  if (names.length > 0) {
    const { rows } = await tx.query(`UPDATE checks SET ${names.map((n, i) => `${n} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING payee`, [id, ...Object.values(fields)]);
    if (rows.length === 0) throw notFound();
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'check.changed', target: rows[0].payee, detail: { fields: names } });
  }
  return getCheck(tx, id);
}

export async function deleteCheck(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM checks WHERE id = $1 RETURNING payee, check_number', [id]);
  if (rows.length === 0) throw notFound();
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'check.removed', target: `${rows[0].check_number || 'Check'}: ${rows[0].payee}` });
}
