// src/services/budget.js
// Budget vs actual for a job whose proposal the client approved. Serves the Budget card on a job's Money tab
// (public/app.js) through GET /api/projects/:id/budget and PUT /api/projects/:id/budget/links (src/app.js).
// Reads the approved estimate version (estimate_versions, 0053; estimates.approved_version, 0054), the job's
// spending as the Money out screen counts it (src/services/ledger.js: labor, card, check, typed cost and
// QuickBooks rows, each counted once) and budget_links (0054), which says which budget line a payment counts against.
//
// Business rules:
//   * The budget is the cost side of the approved estimate: its lines by category, leaving out the markup lines
//     (job site material & labor, overhead & profit) and excluded lines. It never changes after approval, so later
//     edits to the estimate do not move it.
//   * A payment counts against the budget line it is linked to; a payment not linked yet is listed as "not on a
//     line" and still counts toward the job's spending.
//   * Projected cost = for each line the larger of its budget and what was spent on it, plus spending not on a
//     line. Projected profit = the approved total - projected cost.
//   * Money is whole cents. Money rights only: financials.view to read, financials.edit to link (the routes check,
//     and row-level security checks again).

import { HttpError } from '../errors.js';
import { moneyOut } from './ledger.js';

const invalid = (message) => new HttpError(400, 'invalid_budget', message);
// "<source>:<id>" as ledger.js names a row; QuickBooks ids are digits, the rest are uuids.
const ROW_KEY = /^(labor|card|check|cost|books):[A-Za-z0-9-]{1,72}$/;

async function approvedBudget(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  return (await tx.query(
    `SELECT v.lines, v.total_cents::float8 AS "totalCents", v.version, to_char(e.approved_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "approvedOn"
       FROM estimates e JOIN estimate_versions v ON v.estimate_id = e.id AND v.version = e.approved_version
      WHERE e.project_id = $1`,
    [projectId],
  )).rows[0] ?? null;
}

const costLines = (lines) => lines.filter((l) => !l.rule && l.source !== 'excl');

/** The job's budget lines with what was spent on each, the payments not on a line, and the projection. */
export async function getBudget(tx, projectId) {
  const b = await approvedBudget(tx, projectId);
  if (!b) return { approved: false };
  const cost = costLines(b.lines);
  const categories = [...new Set(cost.map((l) => l.category))];
  const links = new Map((await tx.query('SELECT row_key, category FROM budget_links WHERE project_id = $1', [projectId])).rows.map((r) => [r.row_key, r.category]));
  const spent = (await moneyOut(tx)).rows.filter((r) => r.projectId === projectId);
  const lines = categories.map((category) => ({ category, budgetCents: cost.filter((l) => l.category === category).reduce((s, l) => s + l.bidCents, 0), actualCents: 0 }));
  const byCategory = new Map(lines.map((l) => [l.category, l]));
  const open = [];
  for (const r of spent) {
    const key = `${r.source}:${r.id}`;
    const line = byCategory.get(links.get(key));
    if (line) line.actualCents += r.amountCents;
    else open.push({ key, date: r.date, who: r.who ?? r.title ?? '', title: r.title ?? '', category: r.category ?? '', source: r.source, amountCents: r.amountCents });
  }
  // Lines with neither a budget nor spending (the form's unused lines) are left off; they can still be linked to.
  const shown = lines.filter((l) => l.budgetCents > 0 || l.actualCents > 0);
  const openCents = open.reduce((s, r) => s + r.amountCents, 0);
  const budgetCents = lines.reduce((s, l) => s + l.budgetCents, 0);
  const actualCents = lines.reduce((s, l) => s + l.actualCents, 0) + openCents;
  const projectedCostCents = lines.reduce((s, l) => s + Math.max(l.budgetCents, l.actualCents), 0) + openCents;
  return {
    approved: true,
    approvedOn: b.approvedOn,
    version: b.version,
    totalCents: b.totalCents,
    budgetCents,
    actualCents,
    projectedProfitCents: b.totalCents - projectedCostCents,
    lines: shown,
    categories,
    open: open.sort((x, y) => String(y.date ?? '').localeCompare(String(x.date ?? ''))),
  };
}

/** Puts one payment on a budget line ({ key, category }), or takes it off (category null). */
export async function setLink(tx, ctx, projectId, input) {
  const b = await approvedBudget(tx, projectId);
  if (!b) throw new HttpError(409, 'budget_not_approved', 'This job has no approved budget yet.');
  const key = input?.key;
  if (typeof key !== 'string' || !ROW_KEY.test(key)) throw invalid('Choose the payment again.');
  if (input.category === null) {
    await tx.query('DELETE FROM budget_links WHERE project_id = $1 AND row_key = $2', [projectId, key]);
    return;
  }
  const categories = new Set(costLines(b.lines).map((l) => l.category));
  if (typeof input.category !== 'string' || !categories.has(input.category)) throw invalid('Choose one of the budget lines.');
  // The payment must be one of this job's (as Money out counts them), so a link cannot point at another job's money.
  const [source, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
  if (!(await moneyOut(tx)).rows.some((r) => r.projectId === projectId && r.source === source && String(r.id) === id)) throw invalid('That payment is not on this job.');
  await tx.query(
    `INSERT INTO budget_links (company_id, project_id, row_key, category) VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, project_id, row_key) DO UPDATE SET category = $4, updated_at = now()`,
    [ctx.companyId, projectId, key, input.category],
  );
}
