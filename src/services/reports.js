// src/services/reports.js
// The raw rows behind the Dashboard and the Reports screen (public/app.js).
// Serves GET /api/reports/work and GET /api/reports/money in src/app.js.
// Read-only. Reads: projects, project_tasks, project_money, project_payments,
// payment_receipts, project_costs, checks, estimates, estimate_lines and the
// QuickBooks copies qb_invoices and qb_costs.
//
// Business rules:
//   * Two calls, because two audiences: work (jobs and their steps) is for
//     everyone who may see jobs (projects.view); money needs financials.view.
//     The API checks it and row-level security checks it again, so crew and
//     outside collaborators never receive a money row, and a person limited
//     to their assigned jobs only receives those jobs' rows.
//   * The screen does the adding up and the period filter, so each row
//     carries its own calendar day ("2026-12-03", no time zone) and its job.
//   * Amounts are whole US cents.
//   * A job's contract value is the amount typed on its Money tab. A job
//     with none typed uses the total of its QuickBooks invoices instead
//     ("fromBooks"): the company invoices the contract in QuickBooks, so
//     that total is the awarded amount. "booksDate" is the job's earliest
//     QuickBooks invoice day, which the Dashboard uses as the awarded day
//     when none is typed on the job.
//   * Money that came in is listed once: each recorded receipt; then, for a
//     payment line marked paid without receipts (older and imported lines),
//     the part no receipt covers, dated the day the line was marked received;
//     then what QuickBooks shows as paid on its invoices, dated the invoice
//     day (QuickBooks invoices carry no payment day here).
//   * Money that went out is listed once from three places, the same three
//     the job's Profit card adds: costs typed on the job, checks from the
//     register (a check may have no job: overhead), and QuickBooks cost lines.
//     A check that is in the register and in QuickBooks is one payment and is
//     counted once (CHECKS_ALSO_IN_BOOKS in src/services/checks.js).

import { CHECKS_ALSO_IN_BOOKS } from './checks.js';

const DAY = (column) => `to_char(${column}, 'YYYY-MM-DD')`;

/** Jobs the caller may see, archived ones included, and every step on them. */
export async function workData(tx) {
  const jobs = (await tx.query(
    `SELECT p.id, p.name, p.job_number AS "jobNumber", p.client_name AS "clientName", p.address, p.city, p.state, p.zip,
            p.group_id AS "groupId", p.phase_id AS "phaseId", ${DAY('p.start_date')} AS "startDate", ${DAY('p.end_date')} AS "endDate", ${DAY('p.awarded_on')} AS "awardedOn",
            p.archived_at IS NOT NULL AS archived,
            EXISTS (SELECT 1 FROM project_assignments a WHERE a.project_id = p.id AND a.user_id = app_user_id()) AS mine
       FROM projects p WHERE p.stage = 'job' ORDER BY lower(p.name)`,
  )).rows;
  const tasks = (await tx.query(
    `SELECT t.id, t.project_id AS "projectId", t.title, t.is_done AS "isDone", -- Only a 'due' date is a date to act on (0043); a 'noted' one reads as no date here, so it is never late or coming up.
            CASE WHEN t.date_kind = 'due' THEN ${DAY('t.due_date')} END AS "dueDate", CASE WHEN t.date_kind = 'due' THEN to_char(t.due_time, 'HH24:MI') END AS "dueTime"
       FROM project_tasks t JOIN projects p ON p.id = t.project_id AND p.stage = 'job'
      ORDER BY t.due_date NULLS LAST, t.due_time NULLS LAST, t.sort_order`,
  )).rows;
  return { jobs, tasks };
}

/** Every money row of the jobs the caller may see (see the rules at the top). */
export async function moneyData(tx) {
  const rows = async (sql) => (await tx.query(sql)).rows;
  const [contracts, lines, income, openInvoices, costs, estimates, bankOut] = await Promise.all([
    rows(
      `SELECT p.id AS "projectId", COALESCE(m.contract_amount_cents, q.total)::float8 AS "contractCents",
              m.contract_amount_cents IS NULL AS "fromBooks", q.first AS "booksDate"
         FROM projects p
         LEFT JOIN project_money m ON m.project_id = p.id
         LEFT JOIN (SELECT i.project_id, sum(i.total_cents) AS total, ${DAY('min(i.txn_date)')} AS first FROM qb_invoices i GROUP BY i.project_id) q ON q.project_id = p.id
        WHERE COALESCE(m.contract_amount_cents, q.total) IS NOT NULL`,
    ),
    rows(
      `SELECT y.id, y.project_id AS "projectId", y.title, y.amount_cents::float8 AS "amountCents", y.paid_cents::float8 AS "paidCents",
              y.is_change_order AS "isChangeOrder", ${DAY('y.billed_on')} AS "billedOn", ${DAY('y.received_on')} AS "receivedOn", ${DAY('y.created_at')} AS "addedOn"
         FROM project_payments y ORDER BY y.sort_order, y.created_at`,
    ),
    rows(
      `SELECT r.project_id AS "projectId", r.amount_cents::float8 AS "amountCents", ${DAY('r.received_on')} AS "date", r.method, y.title
         FROM payment_receipts r JOIN project_payments y ON y.id = r.payment_id
       UNION ALL
       SELECT y.project_id, (y.paid_cents - COALESCE(s.total, 0))::float8, ${DAY('COALESCE(y.received_on, y.billed_on)')}, 'other', y.title
         FROM project_payments y
         LEFT JOIN LATERAL (SELECT sum(r.amount_cents) AS total FROM payment_receipts r WHERE r.payment_id = y.id) s ON true
        WHERE y.paid_cents - COALESCE(s.total, 0) > 0
       UNION ALL
       -- QuickBooks invoice payments and the payments recorded on a job's lines are the same money once a job is kept in
       -- both, so QuickBooks adds only what it shows beyond the lines (the Jobs list's rule, project-money.js listMoney).
       SELECT q.project_id, (sum(q.total_cents - q.balance_cents) - COALESCE(max(t.paid), 0))::float8, ${DAY('min(q.txn_date)')}, 'books',
              COALESCE(NULLIF(string_agg(NULLIF(q.doc_number, ''), ', '), ''), 'QuickBooks invoice')
         FROM qb_invoices q
         LEFT JOIN (SELECT y.project_id, sum(y.paid_cents) AS paid FROM project_payments y GROUP BY y.project_id) t ON t.project_id = q.project_id
        GROUP BY q.project_id HAVING sum(q.total_cents - q.balance_cents) - COALESCE(max(t.paid), 0) > 0`,
    ),
    rows(
      `SELECT q.project_id AS "projectId", COALESCE(NULLIF(q.doc_number, ''), 'QuickBooks invoice') AS title, q.balance_cents::float8 AS "amountCents",
              ${DAY('q.txn_date')} AS "billedOn"
         -- A job with payment lines says what is still owed itself; QuickBooks balances count only for jobs without.
         FROM qb_invoices q WHERE q.balance_cents > 0 AND NOT EXISTS (SELECT 1 FROM project_payments y WHERE y.project_id = q.project_id)`,
    ),
    rows(
      `SELECT c.project_id AS "projectId", c.description AS title, c.amount_cents::float8 AS "amountCents", ${DAY('c.cost_date')} AS "date",
              c.paid_by AS "paidBy", '' AS category, 'cost' AS source
         FROM project_costs c
       UNION ALL
       -- A register check that QuickBooks also holds is counted once, as its QuickBooks line (src/services/checks.js).
       SELECT k.project_id, k.payee, k.amount_cents::float8, ${DAY('k.check_date')}, 'Check', COALESCE(k.category, ''), 'check' FROM checks k
        WHERE k.id NOT IN (${CHECKS_ALSO_IN_BOOKS}) AND k.voided_on IS NULL
       UNION ALL
       SELECT b.project_id, COALESCE(NULLIF(b.vendor, ''), b.category), b.amount_cents::float8, ${DAY('b.txn_date')}, 'QuickBooks', b.category, 'books' FROM qb_costs b`,
    ),
    rows(
      `SELECT e.project_id AS "projectId", e.kind, e.size_sf AS "sizeSf", ${DAY('e.due_date')} AS "dueDate",
              (SELECT COALESCE(sum(l.bid_cents), 0)::float8 FROM estimate_lines l WHERE l.estimate_id = e.id) AS "totalCents"
         FROM estimates e`,
    ),
    rows(
      // Every withdrawal from a bank account (not a card) on the Reconcile statements and the bank feed, for Reports'
      // "Money out of the bank" (owner, 2026-12-25). It counts the AMEX payment, payroll and transfers too: it is what
      // left the bank, not job costs. Positive cents; reading it follows the Reconcile tables' own row-level security.
      `SELECT ${DAY('l.txn_date')} AS "date", (-l.amount_cents)::float8 AS "amountCents"
         FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id JOIN recon_accounts a ON a.id = s.account_id AND a.kind = 'bank'
        WHERE l.amount_cents < 0`,
    ),
  ]);
  // coveredCents on each line: what QuickBooks shows paid beyond the lines (the 'books' income above), laid against the
  // job's unpaid lines in the Money tab's order (payments first, then change orders; public/app.js paymentsCard), so
  // Home's Collections drops a bill the Money tab and the invoice page already call paid (owner, 2026-12-25, UPS 1450).
  const surplus = new Map(income.filter((r) => r.method === 'books').map((r) => [r.projectId, r.amountCents]));
  for (const l of [...lines.filter((x) => !x.isChangeOrder), ...lines.filter((x) => x.isChangeOrder)]) {
    const left = surplus.get(l.projectId) ?? 0;
    l.coveredCents = Math.min(Math.max(l.amountCents - l.paidCents, 0), left);
    if (left > 0) surplus.set(l.projectId, left - l.coveredCents);
  }
  return { contracts, lines, income, openInvoices, costs, estimates, bankOut };
}
