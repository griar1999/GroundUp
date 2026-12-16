// src/services/accounting.js
// The bookkeeping views of the Money section (owner, 2026-12-12: "make sure those pages and functionalities are
// there", after Tobi's Accounting): the overview at the top of Money > Needs you, the Deposits view and the Month-end
// checklist on Money > Statement. Read-only: every figure comes from tables other screens write.
//
// Reads: checks (the register), recon_accounts / recon_statements / recon_lines (bank and card statements, uploaded or
// from the Plaid feed), qb_payments and qb_invoices (QuickBooks copy), project_payments (billing on jobs), receipts
// (crew receipts waiting for a look), connections and plaid_items (when each last synced).
// Routes: GET /api/money/overview, /api/money/deposits, /api/money/month-end?month=YYYY-MM (src/app.js), for people
// with financials.view; row-level security keeps each company to its own rows.
//
// Rules, and why:
//   * A check has cleared when a bank statement line is matched to it (recon_lines.check_id).
//   * Only checks written on or after the first month the bank has statements for can be outstanding: older ones were
//     paid before Tectura saw the account.
//   * "Uncleared after 3 weeks" counts only checks the statements have covered for 21 days, so a month whose statement
//     is not in yet does not raise false alarms.
//   * A register check is in QuickBooks when QuickBooks holds a payment with the same check number and amount.
//   * A bank line is open when nothing explains it: no check, QuickBooks payment, job, category or note. Money in that
//     is open is an unidentified deposit.

import { HttpError } from '../errors.js';

const DAY = (col) => `to_char(${col}, 'YYYY-MM-DD')`;
const OPEN_LINE = `l.check_id IS NULL AND l.qb_payment_id IS NULL AND l.project_id IS NULL AND COALESCE(l.category, '') = '' AND COALESCE(l.note, '') = '' AND NOT EXISTS (SELECT 1 FROM recon_line_splits sp WHERE sp.line_id = l.id)`;
// Cleared: a bank line is tied to this check, or to another line of the same check (one check entered as several
// register lines, same number and payee; owner, 2026-12-13: #3166 was $3,500 + $792 and the bank paid $4,292).
const SAME_CHECK = `(SELECT s.id FROM checks s WHERE s.id = c.id OR (c.check_number <> '' AND s.company_id = c.company_id AND s.check_number = c.check_number AND lower(s.payee) = lower(c.payee)))`;
// Written as two EXISTS, not one with an OR inside: with the OR, Postgres could not use the recon_lines check_id
// index and took 27 seconds on the real register (owner, 2026-12-14: "Money button is not working"); this form
// gives the same answer for every check in about 0.1 s. Also used by reconcile.js (the Statement list).
export const CLEARED = `(EXISTS (SELECT 1 FROM recon_lines x WHERE x.check_id = c.id) OR (c.check_number <> '' AND EXISTS (
  SELECT 1 FROM checks s JOIN recon_lines x ON x.check_id = s.id
   WHERE s.company_id = c.company_id AND s.check_number = c.check_number AND lower(s.payee) = lower(c.payee))))`;
const IN_QB = `(c.check_number <> '' AND EXISTS (SELECT 1 FROM qb_payments q WHERE q.doc_number = c.check_number AND q.amount_cents = -c.amount_cents))`;

/** The first and last day the bank's statements cover (bank accounts only, not cards), or nulls before any upload. */
async function bankCoverage(tx) {
  const r = (await tx.query(
    `SELECT ${DAY('min(s.month)')} AS start, ${DAY("max(s.month) + interval '1 month' - interval '1 day'")} AS "end"
       FROM recon_statements s JOIN recon_accounts a ON a.id = s.account_id WHERE a.kind = 'bank'`,
  )).rows[0];
  return { start: r.start, end: r.end };
}

const checkRow = (c) => ({ id: c.id, title: c.payee, sub: [c.checkNumber && `Check ${c.checkNumber}`, c.checkDate, c.projectName].filter(Boolean), cents: c.amountCents, checkDate: c.checkDate, href: '#/checks' });

async function outstandingChecks(tx, start, onOrBefore) {
  if (!start) return [];
  return (await tx.query(
    `SELECT c.id, ${DAY('c.check_date')} AS "checkDate", c.check_number AS "checkNumber", c.payee, c.amount_cents::float8 AS "amountCents", p.name AS "projectName"
       FROM checks c LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.amount_cents > 0 AND c.voided_on IS NULL AND c.check_date >= $1::date AND c.check_date <= $2::date AND NOT ${CLEARED}
      ORDER BY c.check_date`,
    [start, onOrBefore],
  )).rows;
}

// A check marked void (0066) that a bank statement line is matched to: the money left anyway.
async function voidedButCleared(tx) {
  return (await tx.query(
    `SELECT c.id, ${DAY('c.check_date')} AS "checkDate", c.check_number AS "checkNumber", c.payee, c.amount_cents::float8 AS "amountCents", p.name AS "projectName"
       FROM checks c LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.voided_on IS NOT NULL AND ${CLEARED}
      ORDER BY c.check_date`,
  )).rows;
}

async function notInBooks(tx, onOrBefore) {
  return (await tx.query(
    `SELECT c.id, ${DAY('c.check_date')} AS "checkDate", c.check_number AS "checkNumber", c.payee, c.amount_cents::float8 AS "amountCents", p.name AS "projectName"
       FROM checks c LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.amount_cents > 0 AND c.voided_on IS NULL AND c.check_date <= $1::date AND NOT ${IN_QB}
      ORDER BY c.check_date`,
    [onOrBefore],
  )).rows;
}

// Bank accounts only (owner, 2026-12-16, once the AMEX card came in through the feed): a card's charges and payments
// are not bank deposits or withdrawals, and its spending is counted from the card ledger; card lines are explained on
// their own statement (reconcile.js labelFromCardLedger).
async function openLines(tx, sign, from = '0001-01-01', to = '9999-12-31') {
  return (await tx.query(
    `SELECT l.id, ${DAY('l.txn_date')} AS date, l.description, l.amount_cents::float8 AS "amountCents", s.id AS "statementId", a.name AS account
       FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id JOIN recon_accounts a ON a.id = s.account_id
      WHERE ${OPEN_LINE} AND a.kind = 'bank' AND l.amount_cents ${sign > 0 ? '>' : '<'} 0 AND l.txn_date BETWEEN $1::date AND $2::date
        AND l.description NOT ILIKE '%reversal%'
      ORDER BY l.txn_date`,
    [from, to],
  )).rows;
}

const lineRow = (l) => ({ id: l.id, title: l.description, sub: [l.date, l.account], cents: l.amountCents, href: `#/reconcile/${l.statementId}` });
const sum = (rows, key = 'amountCents') => rows.reduce((t, r) => t + Math.abs(r[key]), 0);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** The overview at the top of Money > Needs you. */
export async function overview(tx) {
  const now = today();
  const bank = await bankCoverage(tx);
  const outstanding = await outstandingChecks(tx, bank.start, now);
  // Covered by statements for at least three weeks and still not cleared.
  const stale = bank.end ? outstanding.filter((c) => c.checkDate <= addDays(bank.end, -21)) : [];
  const missingQb = await notInBooks(tx, now);
  const voidCleared = await voidedButCleared(tx);
  const deposits = await openLines(tx, 1);
  const withdrawals = await openLines(tx, -1);
  const qb = (await tx.query(`SELECT to_char(synced_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD HH24:MI') AS at FROM connections WHERE provider = 'quickbooks' AND user_id IS NULL`)).rows[0]?.at ?? null;
  const feed = (await tx.query(`SELECT to_char(max(last_synced_at) AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD HH24:MI') AS at FROM plaid_items`).catch(() => ({ rows: [{}] }))).rows[0]?.at ?? null;
  return {
    bankThrough: bank.end,
    tiles: {
      outstanding: { count: outstanding.length, cents: sum(outstanding) },
      notInQuickBooks: { count: missingQb.length, cents: sum(missingQb) },
      bankToExplain: { count: withdrawals.length, cents: sum(withdrawals) },
      unidentifiedDeposits: { count: deposits.length, cents: sum(deposits) },
    },
    exceptions: [
      { key: 'stale', label: 'Checks uncleared after 3 weeks', words: 'Written 21+ days before the last statement and not on it.', cents: sum(stale), rows: stale.map((c) => ({ ...checkRow(c), days: Math.round((Date.parse(now) - Date.parse(c.checkDate)) / 864e5) })) },
      { key: 'deposits', label: 'Deposits not identified', words: 'Money in the bank with no QuickBooks payment, job or note.', cents: sum(deposits), rows: deposits.map(lineRow) },
      { key: 'withdrawals', label: 'Bank withdrawals not explained', words: 'Money out with no check, QuickBooks payment, job or category.', cents: sum(withdrawals), rows: withdrawals.map(lineRow) },
      { key: 'voided', label: 'Voided checks the bank cleared', words: 'Marked void in the register, but a bank statement shows the check paid.', cents: sum(voidCleared), rows: voidCleared.map(checkRow) },
      { key: 'qb', label: 'Checks not in QuickBooks', words: 'In the check register, with no QuickBooks payment of the same number and amount.', cents: sum(missingQb), rows: missingQb.map(checkRow) },
    ].filter((e) => e.rows.length > 0),
    synced: { quickbooks: qb, bankFeed: feed },
  };
}

/** Each line's split across jobs (0067), by line id: [{ projectId, jobName, cents }]. Lines with none are absent. */
export async function lineSplits(tx, lineIds) {
  const out = new Map();
  if (lineIds.length === 0) return out;
  const rows = (await tx.query(
    `SELECT sp.line_id AS "lineId", sp.project_id AS "projectId", p.name AS "jobName", sp.amount_cents::float8 AS cents
       FROM recon_line_splits sp JOIN projects p ON p.id = sp.project_id
      WHERE sp.line_id = ANY($1::uuid[]) ORDER BY sp.line_id, sp.position`,
    [lineIds],
  )).rows;
  for (const r of rows) out.set(r.lineId, [...(out.get(r.lineId) ?? []), { projectId: r.projectId, jobName: r.jobName, cents: r.cents }]);
  return out;
}
const splitWords = (parts) => (parts ? parts.map((p) => `${p.jobName} $${(p.cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`).join(' + ') : '');

/** Every dollar in: each deposit on a bank statement and what explains it, unidentified ones first. */
export async function deposits(tx) {
  const rows = (await tx.query(
    `SELECT l.id, ${DAY('l.txn_date')} AS date, l.description, l.amount_cents::float8 AS "amountCents", s.id AS "statementId", a.name AS account,
            q.payee AS "qbPayee", q.kind AS "qbKind", COALESCE(p.name, qp.name) AS "jobName", COALESCE(l.project_id, q.project_id) AS "projectId",
            COALESCE(l.category, '') AS category, COALESCE(l.note, '') AS note, (${OPEN_LINE}) AS open, l.plaid_txn_id IS NOT NULL AS "fromFeed"
       FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id JOIN recon_accounts a ON a.id = s.account_id
       LEFT JOIN qb_payments q ON q.qb_id = l.qb_payment_id
       LEFT JOIN projects p ON p.id = l.project_id LEFT JOIN projects qp ON qp.id = q.project_id
      WHERE l.amount_cents > 0 AND a.kind = 'bank'
      ORDER BY (${OPEN_LINE}) DESC, l.txn_date DESC`,
  )).rows;
  const splits = await lineSplits(tx, rows.map((r) => r.id));
  return {
    rows: rows.map((r) => ({
      ...r,
      // A deposit split across jobs (0067) reads as each job and its share.
      matched: r.open ? null : [r.qbKind && `QuickBooks ${r.qbKind === 'deposit' ? 'deposit' : 'payment'}${r.qbPayee ? ` · ${r.qbPayee}` : ''}`, r.jobName, splitWords(splits.get(r.id)), r.category, r.note].filter(Boolean).join(' · ') || 'Explained',
    })),
    total: sum(rows),
    unidentified: { count: rows.filter((r) => r.open).length, cents: sum(rows.filter((r) => r.open)) },
  };
}

/**
 * What is still open for one month (YYYY-MM), as a checklist. Each item lists its records; an empty list means the
 * month is done.
 */
export async function monthEnd(tx, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month ?? ''))) throw new HttpError(400, 'invalid_month', 'Choose a month.');
  const first = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const last = addDays(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`, -1);
  const bank = await bankCoverage(tx);
  const old = await outstandingChecks(tx, bank.start, addDays(last, -30));
  const missingQb = await notInBooks(tx, last);
  const deposits = await openLines(tx, 1, first, last);
  const withdrawals = await openLines(tx, -1, first, last);
  const unpaid = (await tx.query(
    `SELECT y.id, y.title, p.name AS job, y.project_id AS "projectId", ${DAY('y.billed_on')} AS billed, (y.amount_cents - y.paid_cents)::float8 AS "amountCents"
       FROM project_payments y JOIN projects p ON p.id = y.project_id
      WHERE y.billed_on IS NOT NULL AND y.billed_on <= $1::date AND y.received_on IS NULL AND y.amount_cents > y.paid_cents AND p.archived_at IS NULL
      UNION ALL
     SELECT NULL, COALESCE(NULLIF(q.doc_number, ''), 'QuickBooks invoice'), p.name, q.project_id, ${DAY('q.txn_date')}, q.balance_cents::float8
       FROM qb_invoices q JOIN projects p ON p.id = q.project_id
      WHERE q.balance_cents > 0 AND q.txn_date <= $1::date AND p.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM project_payments y WHERE y.project_id = q.project_id)
      ORDER BY 5`,
    [last],
  )).rows;
  const receipts = (await tx.query(
    `SELECT r.id, r.supplier, ${DAY('r.receipt_date')} AS date, r.total_cents::float8 AS "amountCents", r.project_id AS "projectId", p.name AS job
       FROM receipts r LEFT JOIN projects p ON p.id = r.project_id
      WHERE r.needs_review AND (r.receipt_date IS NULL OR r.receipt_date <= $1::date) ORDER BY r.receipt_date`,
    [last],
  )).rows;
  const accounts = (await tx.query(
    `SELECT a.id, a.name, s.id AS "statementId", s.closed_at IS NOT NULL AS closed
       FROM recon_accounts a LEFT JOIN recon_statements s ON s.account_id = a.id AND s.month = $1::date
      WHERE a.name NOT LIKE 'Sandbox ·%' AND EXISTS (SELECT 1 FROM recon_statements x WHERE x.account_id = a.id AND x.month <= $1::date)
      ORDER BY a.name`,
    [first],
  )).rows;
  const statements = accounts.filter((a) => !a.closed).map((a) => ({ id: a.statementId ?? a.id, title: a.name, sub: [a.statementId ? 'Statement not closed' : 'No statement for this month'], cents: null, href: a.statementId ? `#/reconcile/${a.statementId}` : '#/reconcile' }));
  const items = [
    { key: 'checks30', label: 'Checks outstanding 30+ days', rows: old.map(checkRow) },
    { key: 'qb', label: 'Checks not in QuickBooks', rows: missingQb.map(checkRow) },
    { key: 'deposits', label: 'Deposits not identified', rows: deposits.map(lineRow) },
    { key: 'withdrawals', label: 'Bank withdrawals not explained', rows: withdrawals.map(lineRow) },
    { key: 'unpaid', label: 'Invoices not paid', rows: unpaid.map((u) => ({ id: u.id ?? `${u.projectId}:${u.title}`, title: `${u.job} · ${u.title}`, sub: [`billed ${u.billed}`], cents: u.amountCents, href: `#/jobs/${u.projectId}` })) },
    { key: 'receipts', label: 'Receipts not reviewed', rows: receipts.map((r) => ({ id: r.id, title: r.supplier, sub: [r.date, r.job ?? 'No job'].filter(Boolean), cents: r.amountCents, href: r.projectId ? `#/jobs/${r.projectId}` : '#/money' })) },
    { key: 'statements', label: 'Statements not closed', rows: statements },
  ].map((i) => ({ ...i, count: i.rows.length, cents: i.rows.reduce((t, r) => t + Math.abs(r.cents ?? 0), 0) }));
  return { month, first, last, done: items.every((i) => i.count === 0), items };
}

/** The bank status columns for the check register: cleared (and when), and whether QuickBooks holds it. */
// outstanding follows the overview's rule: not cleared, and written on or after the bank's first statement month.
export const CHECK_STATUS_COLUMNS = `${CLEARED} AS cleared, (SELECT ${DAY('min(x.txn_date)')} FROM recon_lines x WHERE x.check_id IN ${SAME_CHECK}) AS "clearedOn", ${IN_QB} AS "inQuickBooks",
    (c.amount_cents > 0 AND c.voided_on IS NULL AND NOT ${CLEARED} AND c.check_date >= (SELECT min(s.month) FROM recon_statements s JOIN recon_accounts a ON a.id = s.account_id WHERE a.kind = 'bank')) IS TRUE AS outstanding`;
