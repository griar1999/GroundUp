// QuickBooks, read-only (migration 0029). Serves the QuickBooks connection
// screen (which job is which QuickBooks customer or project, sync now) and
// the QuickBooks cards on a job's Money tab.
//
// The sync copies in, for the jobs that are linked: the customer's invoices
// (with what is still owed, which is how payments received are known) and,
// when "Costs and checks" is on, bill and expense lines tagged to that
// customer. Nothing is ever written to QuickBooks.
//
// The sync runs as the system (it needs the sealed tokens, which no signed-in
// person's queries can read) and is started from POST /api/quickbooks/sync or
// the Worker's daily run. Everything people read goes through row-level
// security: money only with financials.view, links only for settings people.
// Talks to Intuit through the connector in connections.js (refresh, query).

import { HttpError } from '../errors.js';
import { withSystem } from '../db/tenant.js';
import { recordAudit } from './audit.js';
import { autoMatch } from './reconcile.js';

const PAGE = 1000;
// Bills and expenses cannot be asked for by job, so all of them in this window are read and filtered here.
const COST_MONTHS = 24;
const MAX_PAGES = 15;

const cents = (amount) => Math.round(Number(amount ?? 0) * 100);
const clip = (text, max) => (text == null ? null : String(text).slice(0, max));
const words = (text) => String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * The QuickBooks customer a job most likely is. The company names its
 * QuickBooks projects by project number ("UPS 2318"), so a job matches the
 * one customer whose own name (the part after the last ":") carries every
 * number in the job's name; a job without a number must match the name
 * exactly. Two candidates means no guess: a person picks.
 */
export function matchCustomer(jobName, customers) {
  const job = words(jobName);
  const numbers = job.filter((w) => /^\d{3,}$/.test(w));
  const hits = customers.filter((c) => {
    const own = words(String(c.name).split(':').pop());
    return numbers.length > 0 ? numbers.every((n) => own.includes(n)) : own.join(' ') === job.join(' ') && job.length > 0;
  });
  return hits.length === 1 ? hits[0] : null;
}

/** Every row of a QuickBooks query, page by page. */
async function all(app, tokens, entity, where = '') {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const found = (await app.query(tokens, `select * from ${entity}${where} startposition ${page * PAGE + 1} maxresults ${PAGE}`))[entity] ?? [];
    rows.push(...found);
    if (found.length < PAGE) break;
  }
  return rows;
}

/**
 * Copies one company's QuickBooks data in. Each step is its own short
 * transaction so the request to Intuit never holds one open.
 * @returns {{ invoices: number, costs: number, linked: number }}
 */
export async function syncCompany({ db, connectors }, companyId, actorUserId = null) {
  const sys = (fn) => withSystem(db, fn);
  const app = connectors.app('quickbooks');
  const row = (await sys((tx) => tx.query(`SELECT id, token_cipher, settings FROM connections WHERE company_id = $1 AND provider = 'quickbooks' AND token_cipher IS NOT NULL`, [companyId]))).rows[0];
  if (!app || !row) throw new HttpError(409, 'quickbooks_not_connected', 'QuickBooks is not connected.');
  const fail = async (message) => {
    await sys((tx) => tx.query('UPDATE connections SET sync_error = $1 WHERE id = $2', [message, row.id]));
    throw new HttpError(502, 'quickbooks_failed', message);
  };
  try {
    // Intuit's access token lasts an hour and each refresh can hand back a new
    // refresh token, so a sync always refreshes first and keeps what it gets.
    const tokens = await app.refresh(await connectors.open(row.token_cipher));
    const cipher = await connectors.seal(tokens);
    await sys((tx) => tx.query('UPDATE connections SET token_cipher = $1 WHERE id = $2', [cipher, row.id]));

    const customers = (await all(app, tokens, 'Customer')).map((c) => ({ id: String(c.Id), name: clip(c.FullyQualifiedName || c.DisplayName || c.Id, 300) }));
    const links = await sys(async (tx) => {
      await tx.query('DELETE FROM qb_customers WHERE company_id = $1', [companyId]);
      for (const c of customers) await tx.query('INSERT INTO qb_customers (company_id, qb_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [companyId, c.id, c.name]);
      // A link to a customer that is gone from the books is dropped.
      await tx.query('DELETE FROM qb_links l WHERE l.company_id = $1 AND NOT EXISTS (SELECT 1 FROM qb_customers c WHERE c.company_id = l.company_id AND c.qb_id = l.qb_customer_id)', [companyId]);
      const unlinked = (await tx.query(
        'SELECT p.id, p.name FROM projects p WHERE p.company_id = $1 AND p.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM qb_links l WHERE l.project_id = p.id)',
        [companyId],
      )).rows;
      const taken = new Set((await tx.query('SELECT qb_customer_id FROM qb_links WHERE company_id = $1', [companyId])).rows.map((r) => r.qb_customer_id));
      for (const job of unlinked) {
        const hit = matchCustomer(job.name, customers);
        if (!hit || taken.has(hit.id)) continue;
        taken.add(hit.id);
        await tx.query('INSERT INTO qb_links (company_id, project_id, qb_customer_id, auto) VALUES ($1, $2, $3, true)', [companyId, job.id, hit.id]);
      }
      return (await tx.query('SELECT project_id, qb_customer_id FROM qb_links WHERE company_id = $1', [companyId])).rows;
    });
    const jobOf = new Map(links.map((l) => [l.qb_customer_id, l.project_id]));
    const want = row.settings ?? {};

    const invoices = [];
    if ((want.invoices || want.payments) && jobOf.size > 0) {
      const ids = [...jobOf.keys()];
      // Ids are QuickBooks' own numbers; anything else is left out rather than put in a query.
      for (let i = 0; i < ids.length; i += 30) {
        const list = ids.slice(i, i + 30).filter((id) => /^\d+$/.test(id)).map((id) => `'${id}'`).join(', ');
        if (list) invoices.push(...await all(app, tokens, 'Invoice', ` where CustomerRef in (${list})`));
      }
    }

    // The company's own spending categories (owner, 2026-12-11: "pull the categories from QuickBooks"): its active
    // expense accounts, by their full name ("Labor:Framing/Drywall"), offered when a statement line is explained.
    const accounts = await all(app, tokens, 'Account', ' where Active = true');
    const categories = [...new Set(accounts
      .filter((a) => ['Expense', 'Cost of Goods Sold', 'Other Expense'].includes(a.AccountType))
      .map((a) => clip(a.FullyQualifiedName ?? a.Name ?? '', 200)).filter(Boolean))].sort((a, b) => a.localeCompare(b));

    const costs = [];
    // Every payment out and deposit in the books, linked job or not: Reconcile matches statement lines to these.
    const payments = [];
    const since = new Date();
    since.setMonth(since.getMonth() - COST_MONTHS);
    const where = ` where TxnDate >= '${since.toISOString().slice(0, 10)}'`;
    const purchases = await all(app, tokens, 'Purchase', where);
    for (const p of purchases) {
      const details = (p.Line ?? []).map((line) => line.AccountBasedExpenseLineDetail ?? line.ItemBasedExpenseLineDetail).filter(Boolean);
      const jobs = [...new Set(details.map((d) => jobOf.get(String(d.CustomerRef?.value ?? ''))))];
      payments.push({ id: `purchase:${p.Id}`, kind: 'purchase', date: p.TxnDate ?? null, payee: clip(p.EntityRef?.name ?? '', 200), amount: (p.Credit ? 1 : -1) * cents(p.TotalAmt), doc: clip(p.DocNumber ?? '', 60), category: clip(details[0]?.AccountRef?.name ?? details[0]?.ItemRef?.name ?? '', 200), projectId: jobs.length === 1 ? jobs[0] ?? null : null });
    }
    for (const b of await all(app, tokens, 'BillPayment', where)) payments.push({ id: `billpayment:${b.Id}`, kind: 'billpayment', date: b.TxnDate ?? null, payee: clip(b.VendorRef?.name ?? '', 200), amount: -cents(b.TotalAmt), doc: clip(b.DocNumber ?? '', 60), category: 'Bill payment', projectId: null });
    for (const r of await all(app, tokens, 'Payment', where)) payments.push({ id: `payment:${r.Id}`, kind: 'payment', date: r.TxnDate ?? null, payee: clip(r.CustomerRef?.name ?? '', 200), amount: cents(r.TotalAmt), doc: clip(r.PaymentRefNum ?? '', 60), category: 'Payment received', projectId: jobOf.get(String(r.CustomerRef?.value ?? '')) ?? null });
    for (const d of await all(app, tokens, 'Deposit', where)) payments.push({ id: `deposit:${d.Id}`, kind: 'deposit', date: d.TxnDate ?? null, payee: '', amount: cents(d.TotalAmt), doc: '', category: 'Deposit', projectId: null });
    if (want.costs && jobOf.size > 0) {
      const take = (txn, kind, vendor, sign) => {
        for (const line of txn.Line ?? []) {
          const detail = line.AccountBasedExpenseLineDetail ?? line.ItemBasedExpenseLineDetail;
          const projectId = jobOf.get(String(detail?.CustomerRef?.value ?? ''));
          if (!projectId) continue;
          costs.push({ projectId, id: `${kind}:${txn.Id}:${line.Id ?? costs.length}`, kind, vendor: clip(vendor, 200), category: clip(detail.AccountRef?.name ?? detail.ItemRef?.name ?? 'Other', 200), date: txn.TxnDate ?? null, amount: sign * cents(line.Amount) });
        }
      };
      for (const bill of await all(app, tokens, 'Bill', where)) take(bill, 'bill', bill.VendorRef?.name, 1);
      // A Purchase is money paid directly: a check, a card charge or cash. Credit = a refund.
      for (const p of purchases) take(p, { Check: 'check', CreditCard: 'card' }[p.PaymentType] ?? 'cash', p.EntityRef?.name, p.Credit ? -1 : 1);
    }

    await sys(async (tx) => {
      await tx.query('DELETE FROM qb_invoices WHERE company_id = $1', [companyId]);
      for (const inv of invoices) {
        const projectId = jobOf.get(String(inv.CustomerRef?.value ?? ''));
        if (!projectId) continue;
        await tx.query(
          `INSERT INTO qb_invoices (company_id, project_id, qb_id, doc_number, memo, txn_date, due_date, total_cents, balance_cents)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
          [companyId, projectId, String(inv.Id), clip(inv.DocNumber, 60), clip(inv.PrivateNote || inv.CustomerMemo?.value || inv.Line?.find((l) => l.Description)?.Description, 300), inv.TxnDate ?? null, inv.DueDate ?? null, cents(inv.TotalAmt), cents(inv.Balance)],
        );
      }
      // Replaced whole each time: with the costs switch off nothing was read, so nothing stale stays.
      await tx.query('DELETE FROM qb_costs WHERE company_id = $1', [companyId]);
      for (const c of costs) {
        await tx.query(
          'INSERT INTO qb_costs (company_id, project_id, qb_id, kind, vendor, category, txn_date, amount_cents) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING',
          [companyId, c.projectId, c.id, c.kind, c.vendor, c.category, c.date, c.amount],
        );
      }
      await tx.query('DELETE FROM qb_payments WHERE company_id = $1', [companyId]);
      for (const p of payments) {
        if (p.amount === 0) continue;
        await tx.query(
          'INSERT INTO qb_payments (company_id, qb_id, kind, txn_date, payee, amount_cents, doc_number, category, project_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING',
          [companyId, p.id, p.kind, p.date, p.payee, p.amount, p.doc, p.category, p.projectId],
        );
      }
      // New payments in the books may settle statement lines that were waiting.
      await autoMatch(tx, companyId);
      await tx.query("UPDATE connections SET synced_at = now(), sync_error = NULL, settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('categories', $2::jsonb) WHERE id = $1", [row.id, JSON.stringify(categories)]);
      await recordAudit(tx, { companyId, actorUserId, action: 'quickbooks.synced', target: `${invoices.length} invoices, ${costs.length} cost lines` });
    });
    return { invoices: invoices.length, costs: costs.length, linked: jobOf.size };
  } catch (err) {
    if (err instanceof HttpError && err.code === 'quickbooks_failed') throw err;
    // Only our own wording is kept or shown: an unexpected error may carry anything.
    return fail(err instanceof HttpError ? err.message : 'QuickBooks could not be read. Try again.');
  }
}

/** Syncs every connected company (the Worker's daily run). One company failing does not stop the rest. */
export async function syncAll({ db, connectors }) {
  if (!connectors.app('quickbooks')) return 0;
  const { rows } = await withSystem(db, (tx) => tx.query(`SELECT company_id FROM connections WHERE provider = 'quickbooks' AND token_cipher IS NOT NULL`));
  let done = 0;
  for (const { company_id: companyId } of rows) {
    try {
      await syncCompany({ db, connectors }, companyId);
      done += 1;
    } catch {
      // The reason is already stored on the connection for its screen.
    }
  }
  return done;
}

/** For the QuickBooks connection screen: when it last synced, every job with its link, and the customers to pick from. */
export async function status(tx) {
  const c = (await tx.query(`SELECT synced_at AS "syncedAt", sync_error AS "syncError", connected_at IS NOT NULL AS connected FROM connections WHERE provider = 'quickbooks' AND user_id IS NULL`)).rows[0];
  const jobs = (await tx.query(
    `SELECT p.id, p.name, l.qb_customer_id AS "customerId", COALESCE(l.auto, false) AS auto
       FROM projects p LEFT JOIN qb_links l ON l.project_id = p.id
      WHERE p.archived_at IS NULL ORDER BY lower(p.name)`,
  )).rows;
  const customers = (await tx.query('SELECT qb_id AS id, name FROM qb_customers ORDER BY lower(name)')).rows;
  return { connected: c?.connected ?? false, syncedAt: c?.syncedAt ?? null, syncError: c?.syncError ?? null, jobs, customers };
}

/** Sets or clears which QuickBooks customer a job is. The next sync brings its numbers in. */
export async function setLink(tx, ctx, projectId, input) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  const customerId = input?.customerId ? String(input.customerId) : null;
  // What was copied in for the old link no longer belongs to this job.
  await tx.query('DELETE FROM qb_links WHERE project_id = $1', [projectId]);
  if (customerId) {
    if ((await tx.query('SELECT 1 FROM qb_customers WHERE qb_id = $1', [customerId])).rows.length === 0) throw new HttpError(400, 'invalid_request', 'Pick a customer from the list.');
    await tx.query('INSERT INTO qb_links (company_id, project_id, qb_customer_id) VALUES ($1, $2, $3)', [ctx.companyId, projectId, customerId]);
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'quickbooks.linked', target: projectId });
}

/** One job's QuickBooks numbers for its Money tab; null when the job is not linked. */
export async function jobView(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  if ((await tx.query('SELECT 1 FROM qb_links WHERE project_id = $1', [projectId])).rows.length === 0) return null;
  const invoices = (await tx.query(
    `SELECT qb_id AS id, doc_number AS "docNumber", memo, to_char(txn_date, 'YYYY-MM-DD') AS "txnDate", to_char(due_date, 'YYYY-MM-DD') AS "dueDate",
            total_cents::float8 AS "totalCents", balance_cents::float8 AS "balanceCents"
       FROM qb_invoices WHERE project_id = $1 ORDER BY txn_date DESC NULLS LAST, doc_number DESC`,
    [projectId],
  )).rows;
  const costs = (await tx.query(
    `SELECT category, count(*)::int AS lines, sum(amount_cents)::float8 AS "amountCents"
       FROM qb_costs WHERE project_id = $1 GROUP BY category ORDER BY sum(amount_cents) DESC`,
    [projectId],
  )).rows;
  return { invoices, costs };
}
