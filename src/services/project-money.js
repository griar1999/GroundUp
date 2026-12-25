// src/services/project-money.js
// The money side of a job: contract amount, the bills on it (payments) and
// what was spent (costs), plus each company's own payment milestones.
// Serves /api/project-money, /api/projects/:id/money, /api/projects/:id/payments,
// /api/payments/:id, /api/projects/:id/costs, /api/costs/:id and
// /api/settings/milestones in src/app.js; shown in the Payments and Costs
// cards on the job screen, the payment bar on the board and the milestone
// list in Settings (public/app.js).
// Reads/writes: project_money, project_payments, project_costs,
// payment_milestones, projects (existence check), audit_log.
// Schema: 0008_project_money.sql, 0010_schedule_payments_costs.sql.
//
// Business rules:
//   * Money is owner-only by default. Seeing it needs financials.view and
//     changing it needs financials.edit; an owner can grant either to one
//     person. The API checks this and row-level security checks it again.
//   * Amounts are whole US cents everywhere on the server. The screens
//     convert to and from dollars.
//   * "No amount entered" (null) is not the same as a $0 contract.
//   * How a contract is split into bills is each company's own list of
//     milestones (name and percent), written in Settings. No split is built
//     in. The list only fills in a job's payments once; after that the job's
//     payments are its own and can be changed freely.
//   * A payment is "not billed", "billed" (billed_on set) or "received"
//     (received_on set). Received implies billed.
//   * Every change is written to the audit log, without amounts: the log
//     records that money changed and who changed it.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// $1 billion in cents; matches the CHECK in 0008_project_money.sql.
const MAX_CENTS = 100_000_000_000;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const COLUMNS = `project_id AS "projectId", contract_amount_cents::float8 AS "contractAmountCents", payment_status_id AS "paymentStatusId"`;
const PAYMENT_COLUMNS = `id, title, amount_cents::float8 AS "amountCents", to_char(billed_on, 'YYYY-MM-DD') AS "billedOn",
  to_char(received_on, 'YYYY-MM-DD') AS "receivedOn", sort_order AS "sortOrder", is_change_order AS "isChangeOrder", paid_cents::float8 AS "paidCents",
  invoice_step AS "invoiceStep",
  -- A change order priced from receipt items (0048): the items as the client is charged for them, and the markup used.
  items, markup_percent::float8 AS "markupPercent",
  -- The change-order document that covers this line (0046), unless that document was cancelled.
  (SELECT d.id FROM documents d WHERE d.id = project_payments.document_id AND d.status <> 'void') AS "documentId"`;
const COST_COLUMNS = `id, description, amount_cents::float8 AS "amountCents", paid_by AS "paidBy", to_char(cost_date, 'YYYY-MM-DD') AS "costDate"`;
// stepLabel: the schedule step whose completion raises this milestone's invoice (0022).
const MILESTONE_COLUMNS = `id, label, percent::float8 AS percent, sort_order AS "sortOrder", step_id AS "stepId",
  (SELECT s.label FROM status_options s WHERE s.id = payment_milestones.step_id) AS "stepLabel"`;
const EMPTY = { contractAmountCents: null, paymentStatusId: null };

/**
 * Money for every job the caller can see, for the board: the contract, how
 * much has been received, how much is billed and still waited on, and since
 * when (the board flags a bill that has waited too long).
 */
export async function listMoney(tx) {
  const { rows } = await tx.query(
    `SELECT p.id AS "projectId", m.contract_amount_cents::float8 AS "contractAmountCents", m.payment_status_id AS "paymentStatusId",
            -- Money recorded on the job's lines and money QuickBooks shows paid on its invoices are the same payments
            -- once both are kept (owner, 2026-12-12: Jobs showed $115,984 of $64,559), so the larger of the two counts,
            -- never their sum. What is still waited on comes from the lines when the job has any, else from QuickBooks.
            GREATEST(COALESCE(pay.received, 0), COALESCE(qb.received, 0))::float8 AS "receivedCents",
            -- Money QuickBooks shows paid beyond what the lines record settles billed lines too, as the Money tab's
            -- payment list and the invoice page already count it (owner, 2026-12-25: UPS 1450's invoice read Paid in
            -- Full and its Money tab Paid, while the Job tab and Home still showed it outstanding).
            (CASE WHEN EXISTS (SELECT 1 FROM project_payments y WHERE y.project_id = p.id) THEN GREATEST(COALESCE(pay.waiting, 0) - GREATEST(COALESCE(qb.received, 0) - COALESCE(pay.received, 0), 0), 0) ELSE COALESCE(qb.waiting, 0) END)::float8 AS "waitingCents",
            -- Since when, from the same place as what is waited on (8166 showed a date with nothing owed).
            to_char(CASE WHEN EXISTS (SELECT 1 FROM project_payments y WHERE y.project_id = p.id)
                           THEN CASE WHEN COALESCE(pay.waiting, 0) > GREATEST(COALESCE(qb.received, 0) - COALESCE(pay.received, 0), 0) THEN pay.waiting_since END
                         ELSE qb.waiting_since END, 'YYYY-MM-DD') AS "waitingSince",
            -- Each payment line in order, for the card's payment bar: one segment per line.
            (SELECT json_agg(json_build_object('amountCents', y.amount_cents::float8, 'billed', y.billed_on IS NOT NULL, 'received', y.received_on IS NOT NULL) ORDER BY y.sort_order, y.created_at)
               FROM project_payments y WHERE y.project_id = p.id) AS payments
       FROM projects p
       LEFT JOIN project_money m ON m.project_id = p.id
       LEFT JOIN LATERAL (
         -- paid_cents counts part payments too (0021).
         SELECT NULLIF(sum(paid_cents), 0) AS received,
                sum(amount_cents - paid_cents) FILTER (WHERE received_on IS NULL AND billed_on IS NOT NULL) AS waiting,
                min(billed_on) FILTER (WHERE received_on IS NULL) AS waiting_since
           FROM project_payments y WHERE y.project_id = p.id) pay ON true
       LEFT JOIN LATERAL (
         -- Invoices copied in from QuickBooks (0029): received = total less what is still owed.
         SELECT NULLIF(sum(total_cents - balance_cents), 0) AS received, NULLIF(sum(balance_cents), 0) AS waiting,
                min(txn_date) FILTER (WHERE balance_cents > 0) AS waiting_since
           FROM qb_invoices q WHERE q.project_id = p.id) qb ON true
      WHERE m.project_id IS NOT NULL OR pay.received IS NOT NULL OR pay.waiting IS NOT NULL OR qb.received IS NOT NULL OR qb.waiting IS NOT NULL
         OR EXISTS (SELECT 1 FROM project_payments y WHERE y.project_id = p.id)`,
  );
  return rows;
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

// --- Shared checks ------------------------------------------------------------

function cleanCents(value, message) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CENTS) throw new HttpError(400, 'invalid_amount', message);
  return value;
}

function cleanText(value, max, code, message, { required = true } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((required && text.length < 1) || text.length > max) throw new HttpError(400, code, message);
  return text;
}

/** A calendar day as YYYY-MM-DD, null to clear, undefined when not sent. */
function cleanDay(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  // Round-trip through Date so "2026-02-31" is refused rather than rolled over.
  if (typeof value !== 'string' || !DAY.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, 'invalid_date', 'Enter a valid date.');
  }
  return value;
}

/** The job's name, or 404 when the caller's company has no such job. */
async function jobName(tx, projectId) {
  const project = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!project) throw new HttpError(404, 'project_not_found');
  return project.name;
}

const audit = (tx, ctx, action, target) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action, target });

// --- Payment milestones (Settings) -----------------------------------------------

function cleanPercent(value) {
  // Hundredths of a percent as an integer, so 33.33 is exact and 33.333 is refused.
  const hundredths = Math.round(Number(value) * 100);
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value * 100 - hundredths) > 1e-6 || hundredths < 1 || hundredths > 10000) {
    throw new HttpError(400, 'invalid_percent', 'Enter a percent between 0.01 and 100, for example 15 or 33.33.');
  }
  return hundredths / 100;
}

const cleanMilestoneLabel = (label) => cleanText(label, 60, 'invalid_label', 'Enter a name of 1 to 60 characters.');

export async function listMilestones(tx) {
  return (await tx.query(`SELECT ${MILESTONE_COLUMNS} FROM payment_milestones ORDER BY sort_order, created_at`)).rows;
}

export async function createMilestone(tx, ctx, { label, percent }) {
  const clean = cleanMilestoneLabel(label);
  const { rows } = await tx.query(
    `INSERT INTO payment_milestones (company_id, label, percent, sort_order)
     VALUES ($1, $2, $3, (SELECT COALESCE(max(sort_order), -1) + 1 FROM payment_milestones))
     RETURNING ${MILESTONE_COLUMNS}`,
    [ctx.companyId, clean, cleanPercent(percent)],
  );
  await audit(tx, ctx, 'milestone.created', clean);
  return rows[0];
}

export async function updateMilestone(tx, ctx, id, { label, percent, stepId }) {
  // stepId: undefined leaves the tie as it is, null removes it. The step must
  // be one of this company's own schedule steps (row-level security hides others).
  if (stepId !== undefined && stepId !== null) {
    const found = typeof stepId === 'string' && /^[0-9a-f-]{36}$/i.test(stepId)
      && (await tx.query("SELECT 1 FROM status_options WHERE id = $1 AND kind = 'step'", [stepId])).rows.length > 0;
    if (!found) throw new HttpError(400, 'invalid_milestone', 'Choose one of your schedule steps.');
  }
  const { rows } = await tx.query(
    `UPDATE payment_milestones SET label = COALESCE($2, label), percent = COALESCE($3, percent),
            step_id = CASE WHEN $4 THEN $5::uuid ELSE step_id END
      WHERE id = $1 RETURNING ${MILESTONE_COLUMNS}`,
    [id, label === undefined ? null : cleanMilestoneLabel(label), percent === undefined ? null : cleanPercent(percent), stepId !== undefined, stepId ?? null],
  );
  if (rows.length === 0) throw new HttpError(404, 'milestone_not_found');
  // Jobs whose payments were filled in before the tie was made pick it up
  // too, as long as the line still carries the milestone's name and has not
  // been billed. (Only people who may change money can touch those lines;
  // for anyone else row-level security makes this a no-op.)
  if (stepId !== undefined) {
    await tx.query(
      'UPDATE project_payments SET invoice_step = $1 WHERE title = $2 AND billed_on IS NULL AND NOT is_change_order',
      [rows[0].stepLabel ?? '', `${rows[0].label} (${rows[0].percent}%)`.slice(0, 120)],
    );
  }
  await audit(tx, ctx, 'milestone.updated', rows[0].label);
  return rows[0];
}

export async function deleteMilestone(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM payment_milestones WHERE id = $1 RETURNING label', [id]);
  if (rows.length === 0) throw new HttpError(404, 'milestone_not_found');
  await audit(tx, ctx, 'milestone.deleted', rows[0].label);
}

// --- Payments on a job ---------------------------------------------------------------

const PAYMENT_TITLE = 'Enter a name for the payment, 1 to 120 characters.';
const PAYMENT_AMOUNT = 'Enter the payment amount as a number, for example 5000 or 5000.50.';

export async function listPayments(tx, projectId) {
  await jobName(tx, projectId);
  return (await tx.query(`SELECT ${PAYMENT_COLUMNS} FROM project_payments WHERE project_id = $1 ORDER BY sort_order, created_at`, [projectId])).rows;
}

/**
 * Adds a payment line. With changeOrder the line is extra work on top of the
 * contract, so the contract amount goes up by the same figure (0020); without
 * it the line is a share of the contract and the contract stays as it is.
 */
export async function addPayment(tx, ctx, projectId, { title, amountCents, changeOrder = false, receiptLineIds, markupPercent }) {
  const name = await jobName(tx, projectId);
  if (typeof changeOrder !== 'boolean') throw new HttpError(400, 'invalid_payment');
  // A change order priced from receipt items (0048). Each item is charged at its cost plus the markup, worked out
  // per unit and rounded to the cent, and the change order is the sum of its items, so the lines the client sees
  // always add up to the total. The markup is kept on the line for the company; the client is never shown it.
  // An item can be on one change order only.
  let items = null;
  let markup = null;
  let picked = [];
  if (changeOrder && Array.isArray(receiptLineIds) && receiptLineIds.length > 0) {
    // One at a time per job: two requests arriving together must not both find the same items free and bill them twice.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`job-money:${projectId}`]);
    const ids = [...new Set(receiptLineIds)];
    if (ids.length > 100 || ids.some((id) => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))) throw new HttpError(400, 'invalid_payment', 'Choose the items again.');
    markup = Number(markupPercent ?? 0);
    if (!(markup >= 0 && markup <= 500)) throw new HttpError(400, 'invalid_payment', 'Enter the markup as a percentage from 0 to 500.');
    picked = (await tx.query(
      `SELECT l.id, l.description, l.qty::float8 AS qty, l.unit_cents::float8 AS "unitCents"
         FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
        WHERE r.project_id = $1 AND l.id = ANY($2::uuid[]) AND l.payment_id IS NULL ORDER BY r.receipt_date, r.created_at, l.sort_order`,
      [projectId, ids],
    )).rows;
    if (picked.length !== ids.length) throw new HttpError(400, 'invalid_payment', 'One of these items is already on a change order. Open the list again.');
    items = picked.map((l) => ({ description: l.description, qty: l.qty, costCents: l.unitCents, rateCents: Math.round((l.unitCents * (100 + markup)) / 100) }));
    // (cents x (100 + markup) / 100, not cents x 1.15: the first is exact for a half cent, so $32.50 + 15% is $37.38, not $37.37.)
    amountCents = items.reduce((sum, i) => sum + Math.round(i.qty * i.rateCents), 0);
  }
  const cents = cleanCents(amountCents, PAYMENT_AMOUNT);
  if (changeOrder) {
    const raised = await tx.query('UPDATE project_money SET contract_amount_cents = contract_amount_cents + $1 WHERE project_id = $2 AND contract_amount_cents IS NOT NULL RETURNING project_id', [cents, projectId]);
    if (raised.rows.length === 0) throw new HttpError(400, 'contract_required', 'Enter the contract amount first.');
  }
  // A payment line added after the whole job was invoiced (one invoice for the contract and every change order,
  // POST /api/projects/:id/invoice) was on that invoice, so it starts out billed on the day the invoice went out
  // (Pacific day). A change order added afterwards was not on it, so it starts unbilled.
  const { rows } = await tx.query(
    `INSERT INTO project_payments (company_id, project_id, title, amount_cents, is_change_order, sort_order, items, markup_percent, billed_on)
     VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(max(sort_order), -1) + 1 FROM project_payments WHERE project_id = $2), $6::jsonb, $7,
             CASE WHEN NOT $5 THEN (SELECT (max(i.sent_at) AT TIME ZONE 'America/Los_Angeles')::date FROM invoices i
                                     WHERE i.project_id = $2 AND i.payment_id IS NULL AND i.status = 'sent') END)
     RETURNING ${PAYMENT_COLUMNS}`,
    [ctx.companyId, projectId, cleanText(title, 120, 'invalid_payment', PAYMENT_TITLE), cents, changeOrder, items ? JSON.stringify(items) : null, markup],
  );
  if (picked.length > 0) await tx.query('UPDATE receipt_lines SET payment_id = $1 WHERE id = ANY($2::uuid[])', [rows[0].id, picked.map((l) => l.id)]);
  await audit(tx, ctx, 'project.payment_added', name);
  return rows[0];
}

/**
 * Adds the company's milestones to a job as payment lines, split from the contract as signed (the stored amount less
 * the change-order lines, which bill on their own lines). Every job can use it (owner, 2026-12-13):
 *  - a job with no payment lines of its own gets every milestone;
 *  - a job that has some is sent here with replaceIds: its unbilled lines the milestones take the place of (such as a
 *    "Balance" line covering the same money), which are removed first. Lines that are billed, paid, invoiced or carry a
 *    file are never removed. A milestone whose line is already on the job is not added again, so it never doubles up.
 * Change-order lines never block it. New lines go after the job's own lines and before the change orders.
 */
export async function addMilestonePayments(tx, ctx, projectId, { replaceIds } = {}) {
  const name = await jobName(tx, projectId);
  const contract = (await tx.query('SELECT contract_amount_cents::float8 AS cents FROM project_money WHERE project_id = $1', [projectId])).rows[0]?.cents;
  if (contract == null) throw new HttpError(400, 'contract_required', 'Enter the contract amount first.');
  // One at a time per job, so two taps cannot both pass the checks below and fill the milestones twice.
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`job-money:${projectId}`]);
  const milestones = await listMilestones(tx);
  if (milestones.length === 0) throw new HttpError(400, 'no_milestones', 'Add your payment milestones in Settings first.');
  const own = (await tx.query(
    `SELECT id, title, (billed_on IS NULL AND received_on IS NULL AND paid_cents = 0
              AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.payment_id = p.id)
              AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.payment_id = p.id)) AS removable
       FROM project_payments p WHERE project_id = $1 AND NOT is_change_order`, [projectId])).rows;
  // Without replaceIds, a job that already has lines of its own is refused: the person has to see what is replaced.
  if (own.length > 0 && !Array.isArray(replaceIds)) throw new HttpError(409, 'payments_exist', 'This job already has payment lines.');
  const replace = [...new Set(replaceIds ?? [])];
  if (replace.length > 50 || replace.some((id) => typeof id !== 'string')) throw new HttpError(400, 'invalid_payment');
  for (const id of replace) {
    const line = own.find((l) => l.id === id);
    if (!line) throw new HttpError(400, 'invalid_payment', 'One of those lines is not on this job. Open the job again.');
    if (!line.removable) throw new HttpError(409, 'payment_in_use', `"${line.title}" is billed, paid or has a file, so it stays.`);
  }
  if (replace.length) await tx.query('DELETE FROM project_payments WHERE id = ANY($1::uuid[]) AND project_id = $2', [replace, projectId]);
  const kept = new Set(own.filter((l) => !replace.includes(l.id)).map((l) => l.title.trim().toLowerCase()));
  const title = (m) => `${m.label} (${m.percent}%)`.slice(0, 120);
  const adding = milestones.filter((m) => !kept.has(title(m).toLowerCase()));
  if (adding.length === 0) throw new HttpError(409, 'milestones_present', 'This job already has every milestone.');
  const changeOrders = (await tx.query('SELECT COALESCE(sum(amount_cents), 0)::float8 AS cents FROM project_payments WHERE project_id = $1 AND is_change_order', [projectId])).rows[0];
  const base = contract - changeOrders.cents;

  // Work in hundredths of a percent and in running totals: each bill is the
  // difference between two rounded running totals, so the bills always add up
  // to exactly the share of the contract the milestones cover (the whole
  // contract when they total 100%), with no cent lost to rounding.
  let runningHundredths = 0;
  let billedSoFar = 0;
  const added = [];
  for (const m of adding) {
    runningHundredths += Math.round(m.percent * 100);
    const upTo = Math.round((base * runningHundredths) / 10000);
    const made = await tx.query(
      // invoice_step: the step that raises this line's invoice when checked off (0022). Sort order is set just below.
      'INSERT INTO project_payments (company_id, project_id, title, amount_cents, sort_order, invoice_step) VALUES ($1, $2, $3, $4, 0, $5) RETURNING id',
      [ctx.companyId, projectId, title(m), upTo - billedSoFar, m.stepLabel ?? ''],
    );
    added.push(made.rows[0].id);
    billedSoFar = upTo;
  }
  // The job's own lines first (those kept, in their order, then the milestones in Settings order), change orders after.
  const rest = (await tx.query('SELECT id, is_change_order AS co FROM project_payments WHERE project_id = $1 AND NOT (id = ANY($2::uuid[])) ORDER BY sort_order, created_at', [projectId, added])).rows;
  const order = [...rest.filter((l) => !l.co).map((l) => l.id), ...added, ...rest.filter((l) => l.co).map((l) => l.id)];
  await tx.query('UPDATE project_payments p SET sort_order = o.n - 1 FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE p.id = o.id', [order]);
  await audit(tx, ctx, 'project.payments_filled', name);
  return listPayments(tx, projectId);
}

export async function updatePayment(tx, ctx, id, { title, amountCents, billedOn, receivedOn, receiptLineIds, markupPercent }) {
  const billed = cleanDay(billedOn);
  const received = cleanDay(receivedOn);
  // A change order's receipt items, changed from its own page (owner, 2026-12-16: "make the whole card clickable to open
  // the receipt to edit the CO"): the items ticked are the ones on it, priced as when it was made (each item's cost plus
  // the markup per unit, rounded to the cent), and the change order becomes their sum. Items ticked must be this job's,
  // and free or already on this change order. With none ticked it keeps the amount given (or its own) and no items.
  if (receiptLineIds !== undefined) {
    const line = (await tx.query('SELECT project_id, is_change_order, amount_cents::float8 AS cents FROM project_payments WHERE id = $1', [id])).rows[0];
    if (!line) throw new HttpError(404, 'payment_not_found');
    if (!line.is_change_order) throw new HttpError(400, 'invalid_payment', 'Only a change order is priced from receipt items.');
    // One at a time per job, as when a change order is made from items: an item is never on two change orders.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`job-money:${line.project_id}`]);
    const ids = Array.isArray(receiptLineIds) ? [...new Set(receiptLineIds)] : null;
    if (!ids || ids.length > 100 || ids.some((x) => typeof x !== 'string' || !UUID.test(x))) throw new HttpError(400, 'invalid_payment', 'Choose the items again.');
    const markup = Number(markupPercent ?? 0);
    if (!(markup >= 0 && markup <= 500)) throw new HttpError(400, 'invalid_payment', 'Enter the markup as a percentage from 0 to 500.');
    const picked = ids.length === 0 ? [] : (await tx.query(
      `SELECT l.id, l.description, l.qty::float8 AS qty, l.unit_cents::float8 AS "unitCents"
         FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id
        WHERE r.project_id = $1 AND l.id = ANY($2::uuid[]) AND (l.payment_id IS NULL OR l.payment_id = $3) ORDER BY r.receipt_date, r.created_at, l.sort_order`,
      [line.project_id, ids, id],
    )).rows;
    if (picked.length !== ids.length) throw new HttpError(400, 'invalid_payment', 'One of these items is already on another change order. Open the list again.');
    const items = picked.map((l) => ({ description: l.description, qty: l.qty, costCents: l.unitCents, rateCents: Math.round((l.unitCents * (100 + markup)) / 100) }));
    if (items.length > 0) amountCents = items.reduce((sum, i) => sum + Math.round(i.qty * i.rateCents), 0);
    await tx.query('UPDATE receipt_lines SET payment_id = NULL WHERE payment_id = $1 AND NOT (id = ANY($2::uuid[]))', [id, ids]);
    if (ids.length > 0) await tx.query('UPDATE receipt_lines SET payment_id = $1 WHERE id = ANY($2::uuid[])', [id, ids]);
    await tx.query('UPDATE project_payments SET items = $2::jsonb, markup_percent = $3 WHERE id = $1', [id, items.length ? JSON.stringify(items) : null, items.length ? markup : null]);
  }
  // A change order raised the contract by its amount when it was added, so a
  // new amount moves the contract by the difference (all in cents).
  if (amountCents !== undefined) {
    const cents = cleanCents(amountCents, PAYMENT_AMOUNT);
    await tx.query(
      `UPDATE project_money m SET contract_amount_cents = m.contract_amount_cents + $2 - p.amount_cents
         FROM project_payments p WHERE p.id = $1 AND p.is_change_order AND m.project_id = p.project_id AND m.contract_amount_cents IS NOT NULL`,
      [id, cents],
    );
  }
  const { rows } = await tx.query(
    `UPDATE project_payments SET
        title = COALESCE($2, title), amount_cents = COALESCE($3, amount_cents),
        -- Received implies billed: marking a payment received fills in the
        -- billed day if it was never set, and un-billing clears received.
        billed_on = CASE WHEN $4 THEN $5::date WHEN $6 AND $7::date IS NOT NULL THEN COALESCE(billed_on, $7::date) ELSE billed_on END,
        received_on = CASE WHEN $6 THEN $7::date WHEN $4 AND $5::date IS NULL THEN NULL ELSE received_on END,
        -- Marking a line received by hand counts it paid in full; clearing
        -- received (or un-billing) puts it back to nothing paid.
        paid_cents = CASE WHEN $6 AND $7::date IS NOT NULL THEN COALESCE($3, amount_cents)
                          WHEN ($6 AND $7::date IS NULL) OR ($4 AND $5::date IS NULL) THEN 0 ELSE paid_cents END
      WHERE id = $1 RETURNING ${PAYMENT_COLUMNS}, project_id`,
    [
      id,
      title === undefined ? null : cleanText(title, 120, 'invalid_payment', PAYMENT_TITLE),
      amountCents === undefined ? null : cleanCents(amountCents, PAYMENT_AMOUNT),
      billed !== undefined, billed ?? null, received !== undefined, received ?? null,
    ],
  );
  if (rows.length === 0) throw new HttpError(404, 'payment_not_found');
  // A line put back to "nothing paid" cannot keep its recorded payments.
  if (rows[0].paidCents === 0) await tx.query('DELETE FROM payment_receipts WHERE payment_id = $1', [id]);
  const { project_id: projectId, ...payment } = rows[0];
  await audit(tx, ctx, 'project.payment_updated', await jobName(tx, projectId));
  return payment;
}

export async function deletePayment(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM project_payments WHERE id = $1 RETURNING project_id, amount_cents, is_change_order', [id]);
  if (rows.length === 0) throw new HttpError(404, 'payment_not_found');
  // A change order entered by hand raised the contract; removing it takes that back.
  if (rows[0].is_change_order) {
    await tx.query('UPDATE project_money SET contract_amount_cents = contract_amount_cents - $1 WHERE project_id = $2 AND contract_amount_cents IS NOT NULL', [rows[0].amount_cents, rows[0].project_id]);
  }
  await audit(tx, ctx, 'project.payment_removed', await jobName(tx, rows[0].project_id));
}

// --- Payments received (0021) ---------------------------------------------------------

const METHODS = ['check', 'ach', 'card', 'cash', 'other'];
const RECEIPT_COLUMNS = `r.id, r.payment_id AS "paymentId", r.amount_cents::float8 AS "amountCents",
  to_char(r.received_on, 'YYYY-MM-DD') AS "receivedOn", r.method, r.reference`;
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export async function listReceipts(tx, projectId) {
  await jobName(tx, projectId);
  return (await tx.query(`SELECT ${RECEIPT_COLUMNS} FROM payment_receipts r WHERE r.project_id = $1 ORDER BY r.received_on, r.created_at`, [projectId])).rows;
}

/**
 * Records money received from the client. It goes to the chosen line first
 * (when one is named), then to the open lines in order: billed ones before
 * unbilled, then top to bottom. One check can so cover several lines, and a
 * line can be partly paid. More than is still owed on the job is refused
 * rather than guessed at.
 * @returns {Promise<{ applied: Array<{paymentId: string, amountCents: number}> }>}
 */
export async function recordReceipt(tx, ctx, projectId, { amountCents, receivedOn, method, reference, paymentId }) {
  const name = await jobName(tx, projectId);
  if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > MAX_CENTS) {
    throw new HttpError(400, 'invalid_amount', 'Enter the amount received as a number, for example 5000 or 5000.50.');
  }
  const day = cleanDay(receivedOn);
  if (!day) throw new HttpError(400, 'invalid_date', 'Enter the date the payment was received.');
  if (!METHODS.includes(method)) throw new HttpError(400, 'invalid_receipt', 'Choose how it was paid.');
  const ref = cleanText(reference, 40, 'invalid_receipt', 'The check number can be up to 40 characters.', { required: false });

  // Locked so two people recording at once cannot both fill the same line.
  const lines = (
    await tx.query(
      `SELECT id, amount_cents::float8 AS amount, paid_cents::float8 AS paid FROM project_payments
        WHERE project_id = $1 AND paid_cents < amount_cents
        ORDER BY (billed_on IS NULL), sort_order, created_at FOR UPDATE`,
      [projectId],
    )
  ).rows;
  if (paymentId != null) {
    const chosen = lines.findIndex((l) => l.id === paymentId);
    if (chosen < 0) throw new HttpError(400, 'invalid_receipt', 'That payment line is already paid.');
    lines.unshift(...lines.splice(chosen, 1));
  }
  const owed = lines.reduce((sum, l) => sum + (l.amount - l.paid), 0);
  if (amountCents > owed) {
    throw new HttpError(400, 'over_owed', `That is more than is owed on this job (${USD.format(owed / 100)}). Add a change order or payment line first.`);
  }

  const applied = [];
  let left = amountCents;
  for (const line of lines) {
    if (left === 0) break;
    const part = Math.min(left, line.amount - line.paid);
    left -= part;
    await tx.query(
      'INSERT INTO payment_receipts (company_id, project_id, payment_id, amount_cents, received_on, method, reference, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [ctx.companyId, projectId, line.id, part, day, method, ref, ctx.userId],
    );
    // Money in means it was billed; fully paid means received.
    await tx.query(
      `UPDATE project_payments SET paid_cents = paid_cents + $2, billed_on = COALESCE(billed_on, $3::date),
              received_on = CASE WHEN paid_cents + $2 >= amount_cents THEN $3::date ELSE NULL END
        WHERE id = $1`,
      [line.id, part, day],
    );
    applied.push({ paymentId: line.id, amountCents: part });
  }
  await audit(tx, ctx, 'project.payment_received', name);
  return { applied };
}

/** Takes back one recorded payment (a mistake); the line is owed that much again. */
export async function deleteReceipt(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM payment_receipts WHERE id = $1 RETURNING project_id, payment_id, amount_cents', [id]);
  if (rows.length === 0) throw new HttpError(404, 'receipt_not_found');
  await tx.query('UPDATE project_payments SET paid_cents = GREATEST(paid_cents - $2, 0), received_on = NULL WHERE id = $1', [rows[0].payment_id, rows[0].amount_cents]);
  await audit(tx, ctx, 'project.payment_receipt_removed', await jobName(tx, rows[0].project_id));
}

// --- Costs on a job ------------------------------------------------------------------

export async function listCosts(tx, projectId) {
  await jobName(tx, projectId);
  return (await tx.query(`SELECT ${COST_COLUMNS} FROM project_costs WHERE project_id = $1 ORDER BY cost_date NULLS LAST, created_at`, [projectId])).rows;
}

/**
 * Adds a cost. With changeOrder ({ name, amountCents }) the cost is extra work
 * the client pays for, so a change-order line is added to Payments in the same
 * step (and the contract goes up by it, see addPayment). Both are saved
 * together or not at all: a job with no contract amount refuses the whole save.
 * The billable amount (cents) defaults to the cost when left out.
 */
export async function addCost(tx, ctx, projectId, { description, amountCents, paidBy, costDate, changeOrder = null }) {
  const name = await jobName(tx, projectId);
  if (changeOrder !== null && (typeof changeOrder !== 'object' || Array.isArray(changeOrder))) throw new HttpError(400, 'invalid_cost');
  const cents = cleanCents(amountCents, 'Enter the cost as a number, for example 559.83.');
  const { rows } = await tx.query(
    `INSERT INTO project_costs (company_id, project_id, description, amount_cents, paid_by, cost_date)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COST_COLUMNS}`,
    [
      ctx.companyId, projectId,
      cleanText(description, 200, 'invalid_cost', 'Say what the cost was for, in 1 to 200 characters.'),
      cents,
      cleanText(paidBy ?? '', 80, 'invalid_cost', '"Paid by" can be up to 80 characters.', { required: false }),
      cleanDay(costDate) ?? null,
    ],
  );
  await audit(tx, ctx, 'project.cost_added', name);
  if (changeOrder === null) return rows[0];
  const line = await addPayment(tx, ctx, projectId, { title: changeOrder.name, amountCents: changeOrder.amountCents ?? cents, changeOrder: true });
  // The id lets the screen attach the change order's file to its payment line.
  return { ...rows[0], changeOrderPaymentId: line.id };
}

/** Changes a cost's own fields (all four are sent). A change order made from it is a separate Payments line and is not touched. */
export async function updateCost(tx, ctx, id, { description, amountCents, paidBy, costDate }) {
  const { rows } = await tx.query(
    `UPDATE project_costs SET description = $2, amount_cents = $3, paid_by = $4, cost_date = $5 WHERE id = $1 RETURNING ${COST_COLUMNS}, project_id`,
    [
      id,
      cleanText(description, 200, 'invalid_cost', 'Say what the cost was for, in 1 to 200 characters.'),
      cleanCents(amountCents, 'Enter the cost as a number, for example 559.83.'),
      cleanText(paidBy ?? '', 80, 'invalid_cost', '"Paid by" can be up to 80 characters.', { required: false }),
      cleanDay(costDate) ?? null,
    ],
  );
  if (rows.length === 0) throw new HttpError(404, 'cost_not_found');
  const { project_id: projectId, ...cost } = rows[0];
  await audit(tx, ctx, 'project.cost_updated', await jobName(tx, projectId));
  return cost;
}

export async function deleteCost(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM project_costs WHERE id = $1 RETURNING project_id', [id]);
  if (rows.length === 0) throw new HttpError(404, 'cost_not_found');
  await audit(tx, ctx, 'project.cost_removed', await jobName(tx, rows[0].project_id));
}
