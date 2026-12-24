// src/services/invoices.js
// Invoices raised from a job's payment lines, or for the whole job at once
// (0045: the contract and every change order on one invoice), in the Invoicing module: the
// company's sending mode and reminder setting, raising an invoice when a
// schedule step is checked off, sending it to the client, the client's
// private invoice page, and the daily heads-up before a milestone's step.
// Serves the invoicing routes in src/app.js and the daily run in
// src/worker.js. Reads/writes: invoices, companies (invoice_mode,
// reminder_days, next_invoice_number), project_payments (billed_on,
// reminded_for), templates, audit_log.
// Schema and access rules: db/migrations/0022_invoicing.sql.
//
// Two kinds of function live here, and the difference matters:
//   * (tx) from withTenant: reads and settings, limited by row-level security
//     to the signed-in person's company and permissions.
//   * (sys) from withSystem: raising, sending, the public page and the
//     reminder run. These bypass row-level security because the person who
//     checks off a step often may not see money, and the client and the
//     daily run have no login at all. Every one of them is given the company
//     id from the server's own context (or finds one invoice by its secret)
//     and repeats it in each WHERE clause.
//
// Money is whole US cents. Days are calendar days in Pacific time, where the
// companies work: an invoice raised at 5pm in California is dated that day,
// not the next one as UTC would have it.

import { randomToken, sha256Hex } from '../auth/sessions.js';
import { HttpError } from '../errors.js';
import { enabledModules } from '../modules.js';
import { recordAudit } from './audit.js';
import { fillMessage } from './templates.js';
import { invoiceEmail, reminderEmail, paymentReceiptEmail } from './email.js';

export const REMINDER_DAY_CHOICES = [0, 1, 2, 3, 5, 7];

/** Today's date in Pacific time, as YYYY-MM-DD. */
export function pacificToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

const dollars = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// A stored date has no time zone; format it as the day it names.
const longDay = (ymd) => new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

const INVOICE_COLUMNS = `id, payment_id AS "paymentId", number, status, to_char(issued_on, 'YYYY-MM-DD') AS "issuedOn", sent_to AS "sentTo",
  to_char(due_on, 'YYYY-MM-DD') AS "dueOn",
  -- Whether the client's link still works: for 60 days from the last send, paid or not, unless cancelled (see "How long a link works" below).
  (token_hash IS NOT NULL AND sent_at > now() - interval '60 days') AS "linkLive"`;

// --- Due date (0065; owner, 2026-12-13) --------------------------------------------
// Chosen in the send panel each time an invoice goes out. The panel is prefilled from the client's payment terms.

/** Days to pay in a client's written terms: "Net 30" = 30, "Due on receipt" = 0; null when they say neither. */
export function termsDays(terms) {
  const words = String(terms ?? '').toLowerCase();
  const net = words.match(/net\s*(\d{1,3})/);
  if (net) return Number(net[1]);
  return /receipt|on delivery|immediate/.test(words) ? 0 : null;
}

/** YYYY-MM-DD plus some days (calendar days; no time zone involved). */
const addDays = (ymd, days) => new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

/** The due date a new send starts from: the client's terms counted from today (Pacific), or today when it has none. */
export async function dueDefault(query, projectId, today = pacificToday()) {
  const terms = (await query('SELECT cl.payment_terms AS terms FROM projects pr LEFT JOIN clients cl ON cl.id = pr.client_id WHERE pr.id = $1', [projectId])).rows[0]?.terms ?? '';
  return { dueOn: addDays(today, termsDays(terms) ?? 0), terms };
}

// --- Settings (inside the company's transaction) -----------------------------------

// "note": the company's own words at the foot of every invoice (how to pay); see 0045.
const SETTINGS = 'invoice_mode AS mode, reminder_days AS "reminderDays", next_invoice_number AS "nextNumber", invoice_note AS note, markup_percent::float8 AS "markupPercent"';

export async function getSettings(tx) {
  return (await tx.query(`SELECT ${SETTINGS} FROM companies`)).rows[0];
}

/** Owner only, like the other company details; row-level security agrees. */
export async function updateSettings(tx, ctx, { mode, reminderDays, nextNumber, note, markupPercent }) {
  // The usual markup on materials billed through a change order (0048); each change order can still use another.
  if (markupPercent !== undefined && !(typeof markupPercent === 'number' && markupPercent >= 0 && markupPercent <= 500)) throw new HttpError(400, 'invalid_invoicing', 'Enter the markup as a percentage from 0 to 500.');
  if (note !== undefined && (typeof note !== 'string' || note.length > 1000)) throw new HttpError(400, 'invalid_invoicing', 'The payment instructions can be up to 1,000 characters.');
  if (ctx.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only an owner can change how invoices are sent.');
  if (!['auto', 'approval'].includes(mode)) throw new HttpError(400, 'invalid_invoicing', 'Choose how invoices are sent.');
  if (!REMINDER_DAY_CHOICES.includes(reminderDays)) throw new HttpError(400, 'invalid_invoicing', 'Choose when to send the reminder.');
  // The company chooses where its numbering stands (to carry on from an old
  // system, say). It can only move past numbers already used, so no two
  // invoices can ever share a number. Left out, the counter is not touched.
  if (nextNumber !== undefined) {
    if (!Number.isInteger(nextNumber) || nextNumber < 1 || nextNumber > 999999999) throw new HttpError(400, 'invalid_invoicing', 'Enter a whole invoice number from 1 to 999,999,999.');
    const used = (await tx.query('SELECT max(number) AS top FROM invoices')).rows[0].top;
    if (used !== null && nextNumber <= used) throw new HttpError(400, 'number_used', `Invoice ${used} already exists. Choose a number above it.`);
  }
  const { rows } = await tx.query(
    `UPDATE companies SET invoice_mode = $1, reminder_days = $2, next_invoice_number = COALESCE($4, next_invoice_number), invoice_note = COALESCE($5, invoice_note), markup_percent = COALESCE($6, markup_percent) WHERE id = $3 RETURNING ${SETTINGS}`,
    [mode, reminderDays, ctx.companyId, nextNumber ?? null, note === undefined ? null : note.trim(), markupPercent ?? null],
  );
  if (rows.length === 0) throw new HttpError(403, 'forbidden', 'Only an owner can change how invoices are sent.');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'invoicing.updated', target: `${mode}, ${reminderDays} days` });
  return rows[0];
}

/** A job's invoices, for the Payments card. Needs financials.view (row-level security). */
export async function listInvoices(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  return (await tx.query(`SELECT ${INVOICE_COLUMNS} FROM invoices WHERE project_id = $1 ORDER BY number`, [projectId])).rows;
}

/** The step a task stands for, read before it is changed (see the task route). */
export async function stepOfTask(tx, taskId) {
  return (await tx.query('SELECT project_id AS "projectId", title, is_done AS "wasDone" FROM project_tasks WHERE id = $1', [taskId])).rows[0] ?? null;
}

/** Confirms the signed-in person can see this payment line; answers its id. */
export async function paymentInReach(tx, paymentId) {
  const row = (await tx.query('SELECT id FROM project_payments WHERE id = $1', [paymentId])).rows[0];
  if (!row) throw new HttpError(404, 'payment_not_found');
  return row.id;
}

/**
 * Everyone at the client an invoice or document for this job could be e-mailed to: the client's billing
 * address and main address, each of the client's contacts that has an address, and the addresses written
 * on the job itself (client and client PM). One entry per address, the billing address first because
 * that is where an invoice goes when nobody chooses. `query` runs one statement with the caller's own
 * access (a member's transaction, or the system's with companyId checked by the caller).
 * @returns {Promise<{ name: string, email: string, what: string }[]>}
 */
export async function recipients(query, projectId) {
  const job = (await query(
    `SELECT pr.client_name AS "clientName", pr.client_email AS "clientEmail", pr.client_pm AS "clientPm", pr.client_pm_email AS "clientPmEmail",
            cl.id AS "clientId", cl.name, cl.email, cl.billing_email AS "billingEmail",
            k.name AS "coordinatorName", k.email AS "coordinatorEmail"
       FROM projects pr LEFT JOIN clients cl ON cl.id = pr.client_id
       LEFT JOIN coordinators k ON k.id = pr.coordinator_id AND k.company_id = pr.company_id
      WHERE pr.id = $1`,
    [projectId],
  )).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  const contacts = job.clientId ? (await query('SELECT name, title, email FROM client_contacts WHERE client_id = $1 ORDER BY created_at', [job.clientId])).rows : [];
  const list = [
    { name: job.name ?? job.clientName, email: job.billingEmail, what: 'Billing' },
    { name: job.name ?? job.clientName, email: job.email, what: 'Client' },
    { name: job.clientName, email: job.clientEmail, what: 'Client' },
    ...contacts.map((k) => ({ name: k.name, email: k.email, what: k.title || 'Contact' })),
    { name: job.clientPm, email: job.clientPmEmail, what: 'Client PM' },
    // The job's project coordinator (0039; owner, 2026-12-16: "show PM or PC emails as well").
    { name: job.coordinatorName, email: job.coordinatorEmail, what: 'Project coordinator' },
  ];
  const seen = new Set();
  return list.filter((r) => {
    const email = String(r.email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || seen.has(email)) return false;
    seen.add(email);
    r.email = email;
    r.name = r.name || email;
    return true;
  });
}

// --- Raising and sending (system; always scoped by companyId) -----------------------

/**
 * Gives a payment line its invoice, taking the company's next number.
 * The UPDATE on companies locks the counter row, so two steps checked off at
 * the same moment still get different numbers, in order.
 */
async function raise(sys, { companyId, userId }, line) {
  const { rows: [{ number }] } = await sys.query(
    'UPDATE companies SET next_invoice_number = next_invoice_number + 1 WHERE id = $1 RETURNING next_invoice_number - 1 AS number',
    [companyId],
  );
  const { rows } = await sys.query(
    `INSERT INTO invoices (company_id, project_id, payment_id, number, issued_on) VALUES ($1, $2, $3, $4, $5) RETURNING ${INVOICE_COLUMNS}`,
    // A whole-job invoice belongs to no single line (line.id is null).
    [companyId, line.projectId, line.id ?? null, number, pacificToday()],
  );
  await recordAudit(sys, { companyId, actorUserId: userId, action: 'invoice.raised', target: `${number} ${line.title}`.slice(0, 200) });
  return rows[0];
}

/**
 * A schedule step was checked off: raises the invoice for each of the job's
 * payment lines tied to that step. Lines already billed, paid or invoiced are
 * left alone, so ticking a step twice never bills twice.
 * @returns {Promise<{ mode: 'auto'|'approval', invoices: object[] }>}
 */
export async function raiseForStep(sys, ctx, { projectId, stepTitle }) {
  const mode = (await sys.query('SELECT invoice_mode AS mode FROM companies WHERE id = $1', [ctx.companyId])).rows[0]?.mode ?? 'approval';
  const { rows: lines } = await sys.query(
    `SELECT p.id, p.project_id AS "projectId", p.title FROM project_payments p
      WHERE p.company_id = $1 AND p.project_id = $2 AND p.invoice_step <> '' AND lower(p.invoice_step) = lower($3)
        AND p.billed_on IS NULL AND p.amount_cents > 0
        AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.payment_id = p.id)
      ORDER BY p.sort_order, p.created_at`,
    [ctx.companyId, projectId, stepTitle],
  );
  const invoices = [];
  for (const line of lines) invoices.push(await raise(sys, ctx, line));
  return { mode, invoices };
}

/** The invoice of one payment line, raised now if it has none (sending by hand). */
export async function raiseForPayment(sys, ctx, paymentId) {
  const line = (await sys.query(
    `SELECT id, project_id AS "projectId", title, amount_cents::float8 AS "amountCents", paid_cents::float8 AS "paidCents"
       FROM project_payments WHERE company_id = $1 AND id = $2`,
    [ctx.companyId, paymentId],
  )).rows[0];
  if (!line) throw new HttpError(404, 'payment_not_found');
  const existing = (await sys.query(`SELECT ${INVOICE_COLUMNS} FROM invoices WHERE company_id = $1 AND payment_id = $2`, [ctx.companyId, paymentId])).rows[0];
  if (existing) return existing;
  if (line.paidCents >= line.amountCents) throw new HttpError(400, 'nothing_due', 'This payment is already paid.');
  return raise(sys, ctx, line);
}

/** Confirms the signed-in person can see this job; answers its id. */
export async function projectInReach(tx, projectId) {
  const row = (await tx.query('SELECT id FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!row) throw new HttpError(404, 'project_not_found');
  return row.id;
}

/**
 * What an invoice lists, for either kind (system; companyId repeated in every query):
 *   * a line's invoice: that one payment line;
 *   * a whole-job invoice (paymentId null): the contract, then each change
 *     order on its own line. A change order raised the contract amount when
 *     it was added (src/services/project-money.js), so the "Contract" line is
 *     the contract amount less the change orders and the lines add up to the
 *     contract amount. Without a contract amount, the payment lines stand in.
 * "Paid" is what has been received against those lines so far; for the whole job, QuickBooks receipts count too.
 * @returns {{ lines: {product, description, amountCents}[], totalCents: number, paidCents: number }}
 */
async function figures(sys, companyId, { projectId, paymentId, jobName }) {
  const lines = (await sys.query(
    `SELECT id, title, amount_cents::float8 AS "amountCents", paid_cents::float8 AS "paidCents", is_change_order AS "isChangeOrder", items
       FROM project_payments WHERE company_id = $1 AND project_id = $2 ORDER BY sort_order, created_at`,
    [companyId, projectId],
  )).rows;
  // Every line is one row with one charge. A change order priced from receipt items lists its items underneath as a
  // note, quantity and name only (owner, 2026-12-12: one row per item made invoices very long). No item prices, and
  // never the markup or the cost, reach the client's page.
  const qtyWords = (q) => String(Math.round(Number(q) * 100) / 100);
  const rowsOf = (l, product) => (Array.isArray(l.items) && l.items.length > 0
    ? [{ product, description: `${l.title} · ${l.items.length === 1 ? '1 item' : `${l.items.length} items`}`, note: l.items.map((i) => `${qtyWords(i.qty)} ${i.description}`).join(' · '), amountCents: l.amountCents }]
    : [{ product, description: l.title, amountCents: l.amountCents }]);
  if (paymentId) {
    const line = lines.find((l) => l.id === paymentId);
    return { lines: rowsOf(line, line.isChangeOrder ? 'Change Order' : 'Payment'), totalCents: line.amountCents, paidCents: line.paidCents };
  }
  const contract = (await sys.query('SELECT contract_amount_cents::float8 AS cents FROM project_money WHERE company_id = $1 AND project_id = $2', [companyId, projectId])).rows[0]?.cents ?? null;
  const changes = lines.filter((l) => l.isChangeOrder);
  const sum = (list) => list.reduce((total, l) => total + l.amountCents, 0);
  const totalCents = contract ?? sum(lines);
  // Paid on the job: what is recorded on its lines here, or what the client paid on QuickBooks invoices, whichever is
  // larger. Both hold the same payments once a job is kept in both places, so they are never added (the Money tab and
  // the Jobs list follow the same rule, src/services/project-money.js listMoney).
  const inBooks = (await sys.query('SELECT COALESCE(sum(total_cents - balance_cents), 0)::float8 AS cents FROM qb_invoices WHERE company_id = $1 AND project_id = $2', [companyId, projectId])).rows[0].cents;
  return {
    lines: [{ product: 'Contract', description: jobName, amountCents: totalCents - sum(changes) }, ...changes.flatMap((l) => rowsOf(l, 'Change Order'))],
    totalCents,
    paidCents: Math.min(totalCents, Math.max(lines.reduce((total, l) => total + l.paidCents, 0), inBooks)),
  };
}

/**
 * A whole-job invoice bills the full contract, but "billed" everywhere (Outstanding, client balances, the Jobs list,
 * job costs) is the sum of the job's billed payment lines. A job whose lines are only its change orders has no line
 * for the base contract, so that part never counted as billed (owner, 2026-12-24: Little Caesars 0003's invoice went
 * out for $16,344.72 while the job showed $1,708 billed). Whatever part of the contract no line holds becomes a
 * "Contract" line, first in the list, billed on the given day. Nothing is added when the lines already cover it.
 * @returns the cents added, 0 when none
 */
export async function billRemainder(sys, companyId, projectId, day) {
  const { rows: [m] } = await sys.query(
    `SELECT (SELECT contract_amount_cents FROM project_money WHERE company_id = $1 AND project_id = $2)::float8 AS contract,
            COALESCE((SELECT sum(amount_cents) FROM project_payments WHERE company_id = $1 AND project_id = $2), 0)::float8 AS lines,
            COALESCE((SELECT min(sort_order) FROM project_payments WHERE company_id = $1 AND project_id = $2), 0) AS first`,
    [companyId, projectId],
  );
  const rest = Math.round((m?.contract ?? 0) - (m?.lines ?? 0));
  if (!(rest > 0)) return 0;
  await sys.query(
    `INSERT INTO project_payments (company_id, project_id, title, amount_cents, billed_on, sort_order) VALUES ($1, $2, 'Contract', $3, $4::date, $5)`,
    [companyId, projectId, rest, day, m.first - 1],
  );
  return rest;
}

/** The whole-job invoice, raised now if the job has none (sent from the Amount card). */
export async function raiseForJob(sys, ctx, projectId) {
  const job = (await sys.query('SELECT id, name FROM projects WHERE company_id = $1 AND id = $2', [ctx.companyId, projectId])).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  const existing = (await sys.query(`SELECT ${INVOICE_COLUMNS} FROM invoices WHERE company_id = $1 AND project_id = $2 AND payment_id IS NULL`, [ctx.companyId, projectId])).rows[0];
  if (existing) return existing;
  const { totalCents, paidCents } = await figures(sys, ctx.companyId, { projectId, paymentId: null, jobName: job.name });
  if (!(totalCents > 0)) throw new HttpError(400, 'nothing_due', 'Enter the job\'s amount first.');
  if (paidCents >= totalCents) throw new HttpError(400, 'nothing_due', 'This job is already paid.');
  return raise(sys, ctx, { id: null, projectId, title: 'Full invoice' });
}

/**
 * Marks an invoice sent and makes its private link. The line becomes "billed"
 * the day its invoice first goes out. Sending again replaces the link, so the
 * newest email is always the one that works.
 * @param emailing whether an email will really be attempted (mailer set up)
 * @param chosen the addresses the sender picked, when the client has several people; each must be one of
 *   the job's own recipients (see recipients above), so an invoice can never be sent to a typed-in stranger
 * @returns what the email and the screen need; `token` is the link's secret; `toList` is every address to e-mail
 */
export async function send(sys, ctx, invoiceId, { emailing, chosen, dueOn, linkKey = '' }) {
  const found = (await sys.query(
    `SELECT i.id, i.number, i.status, i.payment_id AS "paymentId", i.project_id AS "projectId", COALESCE(p.title, 'Full invoice') AS title,
            pr.name AS "jobName", pr.client_name AS "clientName", -- The client's billing email when it has one (0024), else the job's contact.
            COALESCE((SELECT NULLIF(cl.billing_email, '') FROM clients cl WHERE cl.id = pr.client_id), NULLIF(pr.client_email, ''), pr.client_pm_email, '') AS "clientEmail",
            c.name AS "companyName",
            -- Replies go to an owner: the person who ticked the step may not handle money.
            (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
              WHERE m.company_id = c.id AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1) AS "ownerEmail"
       FROM invoices i LEFT JOIN project_payments p ON p.id = i.payment_id JOIN projects pr ON pr.id = i.project_id JOIN companies c ON c.id = i.company_id
      WHERE i.company_id = $1 AND i.id = $2`,
    [ctx.companyId, invoiceId],
  )).rows[0];
  if (!found) throw new HttpError(404, 'invoice_not_found');
  const { totalCents, paidCents } = await figures(sys, ctx.companyId, found);
  const token = await linkToken(linkKey, invoiceId);
  const today = pacificToday();
  // The due date picked in the send panel: today or later, within a year. Sent without one (older screens), the
  // invoice keeps the date it had, or takes the client's terms.
  if (dueOn !== undefined && (typeof dueOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dueOn) || Number.isNaN(Date.parse(dueOn)) || dueOn < today || dueOn > addDays(today, 366))) {
    throw new HttpError(400, 'invalid_due_date', 'Pick a due date from today to a year ahead.');
  }
  const due = dueOn ?? (await sys.query('SELECT to_char(due_on, \'YYYY-MM-DD\') AS d FROM invoices WHERE id = $1', [invoiceId])).rows[0]?.d
    ?? (await dueDefault((sql, args) => sys.query(sql, args), found.projectId, today)).dueOn;
  let toList = found.clientEmail ? [found.clientEmail] : [];
  if (Array.isArray(chosen) && chosen.length > 0) {
    const allowed = new Set((await recipients((sql, args) => sys.query(sql, args), found.projectId)).map((r) => r.email));
    toList = [...new Set(chosen.map((address) => String(address).trim().toLowerCase()))];
    if (toList.length > 10 || toList.some((address) => !allowed.has(address))) throw new HttpError(400, 'invalid_recipient', 'Choose who to send it to from the client’s people.');
  }
  if (!emailing) toList = [];
  // Kept on the invoice as the addresses it last went to (the column holds 320 characters).
  const to = toList.join(', ').slice(0, 320);
  const { rows } = await sys.query(
    `UPDATE invoices SET status = 'sent', issued_on = CASE WHEN status = 'pending' THEN $3::date ELSE issued_on END,
            sent_at = now(), sent_to = $4, token_hash = $5, due_on = $6::date
      WHERE company_id = $1 AND id = $2 RETURNING ${INVOICE_COLUMNS}`,
    [ctx.companyId, invoiceId, today, to, await sha256Hex(token), due],
  );
  // The line is billed the day its invoice first goes out; a whole-job invoice bills every line of the job not billed yet.
  if (found.paymentId) await sys.query('UPDATE project_payments SET billed_on = COALESCE(billed_on, $3::date) WHERE company_id = $1 AND id = $2', [ctx.companyId, found.paymentId, today]);
  else {
    await billRemainder(sys, ctx.companyId, found.projectId, today);
    await sys.query('UPDATE project_payments SET billed_on = $3::date WHERE company_id = $1 AND project_id = $2 AND billed_on IS NULL', [ctx.companyId, found.projectId, today]);
  }
  const wording = (await sys.query("SELECT subject, body FROM templates WHERE company_id = $1 AND slot = 'invoice'", [ctx.companyId])).rows[0];
  await recordAudit(sys, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'invoice.sent', target: `${found.number} ${found.title}`.slice(0, 200) });
  return {
    invoice: rows[0],
    projectId: found.projectId,
    token,
    to,
    toList,
    replyTo: found.ownerEmail ?? '',
    companyName: found.companyName,
    number: found.number,
    amountDue: dollars(totalCents - paidCents),
    wording: wording && fillMessage(wording, {
      Client: found.clientName, Company: found.companyName, 'Job name': found.jobName,
      'Invoice number': String(found.number), Payment: found.title, Amount: dollars(totalCents - paidCents), 'Due date': longDay(due),
    }),
    // For the e-mail's own wording: "Due on receipt" when due the day it is sent, else the date.
    dueWords: due === today ? 'Due on receipt' : `Due ${longDay(due)}`,
    jobName: found.jobName,
    clientName: found.clientName,
    title: found.title,
  };
}

/** Sends one invoice and emails it. @returns {{ invoice, emailed: boolean, link: string }} */
export async function sendAndEmail({ withSys, mailer, origin, sent: afterSent, linkKey }, ctx, invoiceId, chosen, dueOn) {
  // Whether this company can e-mail at all: its own mailbox (src/services/companymail.js) or the fallback mailer.
  const emailing = mailer.ready ? await mailer.ready(ctx.companyId) : mailer.configured;
  const sent = await withSys((sys) => send(sys, ctx, invoiceId, { emailing, chosen, dueOn, linkKey }));
  const link = `${origin}/invoice#${sent.token}`;
  // One e-mail per person, each with the same private link.
  let emailed = false;
  // Each e-mail is tracked: delivered, opened, and the invoice page viewed (src/services/emailtrack.js).
  const track = { kind: 'invoice', projectId: sent.projectId, refId: sent.invoice.id, origin };
  for (const to of sent.toList) emailed = (await mailer.send({ ...invoiceEmail({ ...sent, to, link }), track }, ctx.companyId)) || emailed;
  // Told to whoever asked to hear of sent invoices (the text alert); it cannot undo the send.
  if (afterSent) await afterSent(ctx, sent.invoice);
  return { invoice: sent.invoice, emailed, link };
}

// --- Payment confirmation (Record a payment, owner 2026-12-11) ---------------------------

const PAID_BY_WORDS = { check: 'Check', ach: 'ACH', card: 'Credit card', cash: 'Cash', other: 'Payment' };

/**
 * E-mails the client's people a confirmation of a payment just recorded on a job: the amount, the day, how it was
 * paid (check or confirmation number) and the balance left on the job. Only addresses from the job's own
 * recipients list (the same list an invoice is sent to: billing, client, contacts, client PM) are accepted, so a
 * typed-in stranger can never be mailed. Counted towards the company's daily limit of outside e-mails (audit
 * action payment.receipt_sent, one per address).
 */
export async function sendPaymentReceipt({ withSys, mailer, origin }, ctx, projectId, { to, amountCents, receivedOn, method, reference }) {
  if (!Array.isArray(to) || to.length === 0) throw new HttpError(400, 'invalid_recipients', 'Tick who gets the confirmation.');
  if (!Number.isSafeInteger(amountCents) || amountCents < 1) throw new HttpError(400, 'invalid_amount', 'Enter the amount received.');
  if (typeof receivedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(receivedOn)) throw new HttpError(400, 'invalid_date', 'Enter the date the payment was received.');
  const ref = String(reference ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const words = PAID_BY_WORDS[method] ?? 'Payment';
  const how = ref ? `${words} ${method === 'check' ? `#${ref}` : `confirmation ${ref}`}` : words;
  const out = await withSys(async (sys) => {
    const job = (await sys.query(
      `SELECT pr.id AS "projectId", pr.name AS "jobName", pr.client_name AS "clientName", c.name AS "companyName",
              (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
                WHERE m.company_id = c.id AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1) AS "ownerEmail"
         FROM projects pr JOIN companies c ON c.id = pr.company_id WHERE pr.company_id = $1 AND pr.id = $2`,
      [ctx.companyId, projectId],
    )).rows[0];
    if (!job) throw new HttpError(404, 'project_not_found');
    const allowed = new Set((await recipients((sql, args) => sys.query(sql, args), projectId)).map((r) => r.email));
    const list = [...new Set(to.map((x) => String(x).trim().toLowerCase()))].slice(0, 20);
    if (list.some((x) => !allowed.has(x))) throw new HttpError(400, 'invalid_recipients', 'Choose from the job\'s own people.');
    const { totalCents, paidCents } = await figures(sys, ctx.companyId, { projectId, paymentId: null, jobName: job.jobName });
    await recordAudit(sys, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'payment.receipt_sent', target: job.jobName, detail: { emails: list.length } });
    return { job, list, left: Math.max(0, totalCents - paidCents) };
  });
  let emailed = 0;
  for (const address of out.list) {
    const ok = await mailer.send({ ...paymentReceiptEmail({
      to: address, replyTo: out.job.ownerEmail ?? '', companyName: out.job.companyName, jobName: out.job.jobName, clientName: out.job.clientName,
      amount: dollars(amountCents), day: longDay(receivedOn), how, balance: out.left > 0 ? dollars(out.left) : '',
    }), track: origin ? { kind: 'payment_receipt', projectId, origin } : undefined }, ctx.companyId);
    if (ok) emailed += 1;
  }
  return { emailed, to: out.list };
}

// --- The client's page (no login; the secret in the link is the only key) -----------

// --- How long a link works (owner, 2026-12-20) --------------------------------------------------------------------
// A client's invoice link works for 60 days from the last time the invoice was sent, and keeps working once the
// invoice is paid: the page then shows Paid in Full (owner, 2026-12-20; it was "until paid" from 2026-12-14).
// The link never changes: sending the invoice again e-mails the same link and starts its 60 days afresh. A person
// who handles money can still cancel it (cancelLink), which ends it at once; sending again after that brings the
// same link back.
// Why the same link: only the link's hash is stored (token_hash), so the secret cannot be read back. It is instead
// worked out the same way each time from the invoice's id and a server-only key (HMAC-SHA256 with a key derived
// from CONNECTIONS_KEY by HKDF, so it is never the key that seals connection tokens). Without that key (local
// development) each send makes a random link, as before. Changing CONNECTIONS_KEY changes every link at its next send.
const LINK_DAYS = 60;

const linkKeys = new Map();
/** @returns the link's secret for this invoice: the same for every send while the server key stays the same. */
export async function linkToken(linkKey, invoiceId) {
  if (!linkKey) return randomToken();
  if (!linkKeys.has(linkKey)) {
    linkKeys.set(linkKey, (async () => {
      const raw = Uint8Array.from(atob(linkKey), (ch) => ch.charCodeAt(0));
      const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('tectura invoice link v1') },
        base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'],
      );
    })());
  }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await linkKeys.get(linkKey), new TextEncoder().encode(`invoice:${invoiceId}`)));
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Ends an invoice's private link now; the invoice itself stays, and sending it again makes a new link. Invoices are
 * written only as the system (0022: the app role cannot change them), so the route first confirms with the person's
 * own access that they can see the invoice, and this runs as the system with the company named.
 */
export async function cancelLink(sys, ctx, invoiceId) {
  const row = (await sys.query('UPDATE invoices SET token_hash = NULL WHERE company_id = $1 AND id = $2 AND token_hash IS NOT NULL RETURNING number', [ctx.companyId, invoiceId])).rows[0];
  if (!row) throw new HttpError(404, 'invoice_not_found', 'This invoice has no link to cancel.');
  await recordAudit(sys, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'invoice.link_cancelled', target: String(row.number) });
  return { cancelled: true };
}

export async function publicView(db, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) throw new HttpError(404, 'invoice_not_found');
  const hash = await sha256Hex(token);
  // Everything on the page is read with the system's access, found only by the link's secret.
  return db.transaction(async (sys) => {
    const row = await pageRow(sys, 'i.token_hash = $1 AND i.status = $2', [hash, 'sent']);
    if (!row) throw new HttpError(404, 'invoice_not_found');
    // 60 days from the last send (see "How long a link works"); paid or not makes no difference.
    const age = (await sys.query(`SELECT sent_at > now() - make_interval(days => $2) AS live FROM invoices WHERE token_hash = $1`, [hash, LINK_DAYS])).rows[0];
    if (!age?.live) throw new HttpError(410, 'invoice_link_expired', `This link has expired. Ask ${row.companyName} to send the invoice again.`);
    const { companyId, projectId, paymentId, ...shown } = row;
    const sums = await figures(sys, companyId, { projectId, paymentId, jobName: row.jobName });
    // Each opening of the page is counted (first, last, how many; email tracking, 0070): the company sees "Viewed".
    await sys.query('UPDATE invoices SET first_viewed_at = COALESCE(first_viewed_at, now()), last_viewed_at = now(), view_count = view_count + 1 WHERE token_hash = $1', [hash]);
    // amountCents is the invoice's total (kept under its old name for the line-invoice page and its tests).
    return { ...shown, ...sums, amountCents: sums.totalCents };
  });
}

/**
 * The same invoice page for the company itself (owner, 2026-12-16: "a link to that invoice, show a pop-up with view
 * invoice or cancel"): GET /api/invoices/:id. The route first confirms, under the person's own access, that they can
 * reach the invoice; this then reads it as the system with the company named. Unlike the client's link it still
 * opens once paid (showing Paid in Full) or after its link was cancelled.
 */
export async function ownView(sys, companyId, id) {
  const row = await pageRow(sys, 'i.id = $1 AND i.company_id = $2', [id, companyId]);
  if (!row) throw new HttpError(404, 'invoice_not_found');
  const { companyId: _c, projectId, paymentId, ...shown } = row;
  const sums = await figures(sys, companyId, { projectId, paymentId, jobName: row.jobName });
  // projectId: the page's way back to its job.
  return { ...shown, ...sums, amountCents: sums.totalCents, projectId };
}

/** One invoice's page fields (who from, bill to, number and dates), found by `where` over invoices i. */
async function pageRow(sys, where, args) {
  return (await sys.query(
      `SELECT i.company_id AS "companyId", i.project_id AS "projectId", i.payment_id AS "paymentId",
              i.number, to_char(i.issued_on, 'YYYY-MM-DD') AS "issuedOn", to_char(i.due_on, 'YYYY-MM-DD') AS "dueOn", COALESCE(p.title, 'Full invoice') AS title,
              pr.name AS "jobName", pr.client_name AS "clientName", pr.address, pr.city, pr.state, pr.zip,
              -- Bill to: the client's own address when the job is tied to a client record that has one (0024).
              cl.address_line AS "clientAddress", cl.city AS "clientCity", cl.region AS "clientRegion", cl.postal_code AS "clientPostalCode",
              c.name AS "companyName", c.phone AS "companyPhone", c.address_line AS "companyAddress", c.city AS "companyCity", c.region AS "companyRegion", c.postal_code AS "companyPostalCode",
              c.invoice_note AS note,
              -- The company's e-mail address on the invoice: the mailbox it sends Metivo's e-mails from
              -- (the Gmail connection an owner or office person switched on for that, src/services/companymail.js),
              -- so the address the client sees is the one the invoice came from. Without one, the owner's own address.
              COALESCE(
                (SELECT NULLIF(g.account_label, '') FROM connections g
                   JOIN memberships gm ON gm.company_id = g.company_id AND gm.user_id = g.user_id AND gm.status = 'active' AND gm.role::text IN ('owner', 'office')
                  WHERE g.company_id = c.id AND g.provider = 'gmail' AND g.user_id IS NOT NULL AND g.token_cipher IS NOT NULL AND g.settings->>'sendForCompany' = 'true'
                    AND g.account_label LIKE '%@%'
                  ORDER BY g.updated_at DESC LIMIT 1),
                (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
                  WHERE m.company_id = c.id AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1)) AS "companyEmail",
              -- 0 = the company has no logo; otherwise the page asks for it with the same secret link (see /api/public/invoice/:token/logo).
              CASE WHEN c.logo_mime IS NULL THEN 0 ELSE c.logo_version END AS "logoVersion"
         FROM invoices i LEFT JOIN project_payments p ON p.id = i.payment_id JOIN projects pr ON pr.id = i.project_id
         LEFT JOIN clients cl ON cl.id = pr.client_id AND cl.company_id = i.company_id
         JOIN companies c ON c.id = i.company_id
        WHERE ${where}`,
      args,
    )).rows[0];
}

/** The company an invoice link belongs to, or null: the only way a client's browser is told whose logo to show. */
export async function companyOfToken(db, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  return (await db.transaction((sys) => sys.query(`SELECT company_id AS "companyId" FROM invoices i WHERE i.token_hash = $1 AND i.status = 'sent'`, [hash]))).rows[0]?.companyId ?? null;
}

// --- The daily reminder (system; run by the Worker's schedule) ---------------------

/**
 * Emails the owner and the client a heads-up for each milestone whose step is
 * scheduled within the company's reminder days and is not done or invoiced
 * yet. A reminder only: nothing is billed here.
 *
 * A line is marked (reminded_for) only when an email really went out, so
 * nothing is lost while email is not set up, and marked with the step's date
 * so a rescheduled step is reminded about again.
 * @returns {Promise<number>} how many milestones were reminded about
 */
export async function runReminders({ db, mailer, today = pacificToday() }) {
  if (!mailer.configured) return 0;
  const { rows } = await db.transaction((sys) => sys.query(
    `SELECT DISTINCT ON (p.id) p.id, p.company_id AS "companyId", p.title, p.amount_cents::float8 AS "amountCents",
            t.title AS step, to_char(t.due_date, 'YYYY-MM-DD') AS "dueDate",
            pr.name AS "jobName", pr.client_name AS "clientName", -- The client's billing email when it has one (0024), else the job's contact.
            COALESCE((SELECT NULLIF(cl.billing_email, '') FROM clients cl WHERE cl.id = pr.client_id), NULLIF(pr.client_email, ''), pr.client_pm_email, '') AS "clientEmail",
            c.name AS "companyName", pl.modules AS "planModules", c.modules_off AS "modulesOff",
            ARRAY(SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
                   WHERE m.company_id = c.id AND m.role = 'owner' AND m.status = 'active') AS owners,
            (SELECT row_to_json(w) FROM (SELECT subject, body FROM templates WHERE company_id = c.id AND slot = 'milestone_reminder') w) AS wording
       FROM project_payments p
       JOIN projects pr ON pr.id = p.project_id AND pr.archived_at IS NULL
       JOIN companies c ON c.id = p.company_id
       JOIN plans pl ON pl.id = c.plan_id
       JOIN project_tasks t ON t.project_id = p.project_id AND lower(t.title) = lower(p.invoice_step) AND NOT t.is_done AND t.due_date IS NOT NULL AND t.date_kind = 'due'
      WHERE p.invoice_step <> '' AND p.billed_on IS NULL AND p.amount_cents > 0 AND c.reminder_days > 0
        AND t.due_date BETWEEN $1::date AND $1::date + c.reminder_days
        AND p.reminded_for IS DISTINCT FROM t.due_date
        AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.payment_id = p.id)
      ORDER BY p.id, t.due_date`,
    [today],
  ));
  let reminded = 0;
  for (const r of rows) {
    // A company whose plan lacks invoicing, or whose owner switched it off, gets nothing.
    if (!enabledModules(r.planModules, r.modulesOff).includes('invoicing')) continue;
    const values = { Client: r.clientName, Company: r.companyName, 'Job name': r.jobName, Step: r.step, Date: longDay(r.dueDate), Payment: r.title, Amount: dollars(r.amountCents) };
    const wording = r.wording ? fillMessage(r.wording, values) : null;
    let sent = false;
    for (const to of new Set([...r.owners, r.clientEmail].filter(Boolean))) {
      sent = (await mailer.send(reminderEmail({ to, replyTo: r.owners[0], companyName: r.companyName, wording, values }), r.companyId)) || sent;
    }
    if (!sent) continue;
    await db.transaction((sys) => sys.query('UPDATE project_payments SET reminded_for = $3::date WHERE company_id = $1 AND id = $2', [r.companyId, r.id, r.dueDate]));
    reminded += 1;
  }
  return reminded;
}
