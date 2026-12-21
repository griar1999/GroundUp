// Job costs: one report of where each job's money came from and went.
// Serves Money > Job costs (public/app.js, jobCostsScreen) through
// GET /api/reports/job-costs (financials.view, see src/app.js).
//
// It reads nothing of its own. It joins three readers that already exist, so
// the figures always agree with the screens built on them:
//   - reports.workData   the jobs (name, number, archived)
//   - reports.moneyData  money in: payment lines, receipts, QuickBooks invoices
//   - ledger.moneyOut    money out, each dollar counted once across the labor
//                        ledger, the AMEX ledger (the Google sheet's copy), the
//                        check register, costs typed on jobs, payments to subs
//                        (src/services/subpay.js) and QuickBooks
//
// Money in, per job: when QuickBooks holds invoices for the job, those are
// what was billed (paid part + open balance) and collected (paid part).
// Otherwise Tectura's own payment lines are: billed = lines with a billed day,
// collected = receipts and paid amounts on them. The two are never added
// together, because the office often types the same invoice in both places.
//
// All amounts are cents. Spending with no job (or on a job that no longer
// exists) is overhead and shown on its own line, never spread over the jobs.

import { workData, moneyData } from './reports.js';
import { moneyOut } from './ledger.js';

// Money-out sources (ledger.countOnce) as the report names its columns.
export const COST_KINDS = { labor: 'labor', card: 'amex', check: 'checks', books: 'bills', cost: 'typed', sub: 'subs' };

const blankCosts = () => ({ labor: 0, amex: 0, checks: 0, bills: 0, typed: 0, subs: 0, total: 0 });
const add = (costs, r) => { const k = COST_KINDS[r.source] ?? 'bills'; costs[k] += r.amountCents; costs.total += r.amountCents; };
const sum = (list) => list.reduce((t, r) => t + r.amountCents, 0);

/** Largest first, at most `n` lines: [{ name, cents }]. */
function top(map, n) {
  return [...map].map(([name, cents]) => ({ name, cents })).sort((a, b) => b.cents - a.cents).slice(0, n);
}

/**
 * Puts the three readers' rows together, per job. Pure, so the rules are tested without a database.
 * @param {{ jobs: object[], money: object, rows: object[] }} data
 */
export function jobCosts({ jobs, money, rows }) {
  const known = new Set(jobs.map((j) => j.id));
  const by = (list) => { const m = new Map(); for (const r of list) { if (!m.has(r.projectId)) m.set(r.projectId, []); m.get(r.projectId).push(r); } return m; };
  const lines = by(money.lines);
  const income = by(money.income);
  const open = by(money.openInvoices);
  const contract = new Map(money.contracts.map((c) => [c.projectId, c.contractCents]));
  const spent = by(rows.filter((r) => r.projectId && known.has(r.projectId)));

  const out = jobs.map((j) => {
    const paidInBooks = (income.get(j.id) ?? []).filter((r) => r.method === 'books');
    const owedInBooks = open.get(j.id) ?? [];
    const fromBooks = paidInBooks.length + owedInBooks.length > 0;
    let billed, collected;
    if (fromBooks) {
      collected = sum(paidInBooks);
      billed = collected + sum(owedInBooks);
    } else {
      billed = sum((lines.get(j.id) ?? []).filter((l) => l.billedOn));
      collected = sum((income.get(j.id) ?? []).filter((r) => r.method !== 'books'));
    }
    const costs = blankCosts();
    const categories = new Map();
    const vendors = new Map();
    for (const r of spent.get(j.id) ?? []) {
      add(costs, r);
      const cat = r.category || 'No category';
      categories.set(cat, (categories.get(cat) ?? 0) + r.amountCents);
      const who = r.who || 'Not named';
      vendors.set(who, (vendors.get(who) ?? 0) + r.amountCents);
    }
    const profit = billed - costs.total;
    return {
      id: j.id,
      name: j.name,
      jobNumber: j.jobNumber ?? null,
      archived: Boolean(j.archived),
      contractCents: contract.get(j.id) ?? null,
      billedFrom: fromBooks ? 'books' : 'tectura',
      billedCents: billed,
      collectedCents: collected,
      // Paid more than billed (a deposit typed as received) is not "owed" back.
      owedCents: Math.max(0, billed - collected),
      costs,
      profitCents: profit,
      // Margin only means something once something was billed.
      margin: billed > 0 ? profit / billed : null,
      categories: top(categories, 8),
      vendors: top(vendors, 8),
    };
  // A job no money has moved on yet (only a contract typed, or nothing) would only be a row of zeros.
  }).filter((j) => j.billedCents || j.collectedCents || j.costs.total);

  const overhead = blankCosts();
  const overheadCats = new Map();
  for (const r of rows) {
    if (r.projectId && known.has(r.projectId)) continue;
    add(overhead, r);
    const cat = r.category || 'No category';
    overheadCats.set(cat, (overheadCats.get(cat) ?? 0) + r.amountCents);
  }

  const totals = { billedCents: 0, collectedCents: 0, owedCents: 0, costs: blankCosts(), profitCents: 0 };
  for (const j of out) {
    totals.billedCents += j.billedCents;
    totals.collectedCents += j.collectedCents;
    totals.owedCents += j.owedCents;
    totals.profitCents += j.profitCents;
    for (const k of Object.keys(totals.costs)) totals.costs[k] += j.costs[k];
  }
  // The newest AMEX charge: the sheet is copied in by hand, so the screen says how far it reaches.
  const amexThrough = rows.filter((r) => r.source === 'card' && r.date).reduce((max, r) => (max && max > r.date ? max : r.date), null);
  return { jobs: out, overhead: { costs: overhead, categories: top(overheadCats, 8) }, totals, amexThrough };
}

/** The report for the caller's company (row-level security scopes every reader). */
export async function jobCostsData(tx) {
  const [{ jobs }, money, { rows }] = [await workData(tx), await moneyData(tx), await moneyOut(tx)];
  return jobCosts({ jobs, money, rows });
}
