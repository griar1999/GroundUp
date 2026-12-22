// Reconcile (migration 0030): bank and card statements checked line by line
// against QuickBooks and the check register. Serves More -> Reconcile and one
// statement's screen. Reads qb_payments (filled by the QuickBooks sync in
// quickbooks.js) and checks (checks.js); writes recon_accounts,
// recon_statements and recon_lines.
//
// Statement files are read in the browser; only their rows arrive here.
// Amounts are whole cents, signed: negative is money out of the account.
//
// Matching follows the rules the owner already uses elsewhere:
//   * a check line matches the register check with the same number and exact
//     amount, written on or before the day it cleared;
//   * any line matches the QuickBooks payment with the exact amount, within
//     7 days, whose number or payee appears on the line;
//   * a deposit (money in) needs no payer name: the exact amount within 7 days is enough, when only one fits;
//   * a match is made automatically only when exactly one candidate fits.
//     Anything else is offered to a person, and what a person decides is
//     never changed by a later automatic pass.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { CLEARED, lineSplits } from './accounting.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CENTS = 100_000_000_000;
const MAX_ROWS = 3000;
// How far a statement date may sit from the date in the books.
const DAYS = 7;
// A bank may show a check a few days before the date written in the register (owner, 2026-12-13: #3160 was paid on
// May 19 and is dated May 20 in the sheet).
const EARLY_DAYS = 5;
const dayPlus = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const invalid = (message) => new HttpError(400, 'invalid_request', message);
const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const isCents = (value) => Number.isSafeInteger(value) && Math.abs(value) <= MAX_CENTS;
/** Check numbers compare without leading zeros or case: "002291" is "2291". */
export const checkKey = (value) => String(value ?? '').trim().toUpperCase().replace(/^0+/, '');
const squash = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const daysApart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

/**
 * Whether a statement line names this QuickBooks payment: its check or
 * reference number, or the payee (the whole name, or its first word when that
 * is at least four letters, since statements shorten names: "HOME DEPOT #6612").
 */
export function namesPayment(line, payment) {
  if (payment.docNumber && line.checkNumber && checkKey(payment.docNumber) === checkKey(line.checkNumber)) return true;
  const where = squash(line.description);
  const payee = squash(payment.payee);
  if (payee.length >= 4 && where.includes(payee)) return true;
  const first = squash(String(payment.payee ?? '').trim().split(/\s+/)[0]);
  return first.length >= 4 && where.includes(first);
}

const LINE_COLUMNS = `l.id, l.position, to_char(l.txn_date, 'YYYY-MM-DD') AS "txnDate", l.description, l.amount_cents::float8 AS "amountCents",
  l.check_number AS "checkNumber", l.check_id AS "checkId", l.qb_payment_id AS "qbPaymentId", l.project_id AS "projectId", l.category, l.note, l.matched_by AS "matchedBy"`;
const PAYMENT_COLUMNS = `q.qb_id AS id, q.kind, to_char(q.txn_date, 'YYYY-MM-DD') AS "txnDate", q.payee, q.amount_cents::float8 AS "amountCents",
  q.doc_number AS "docNumber", q.category, q.project_id AS "projectId"`;

/**
 * Matches every line nobody has decided yet, on statements that are still
 * open. Works for one company whether run by a person's request or by the
 * QuickBooks sync (the system), so every query names the company.
 * @returns {number} how many lines gained a match
 */
export async function autoMatch(tx, companyId) {
  const lines = (await tx.query(
    `SELECT ${LINE_COLUMNS} FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id
      WHERE l.company_id = $1 AND s.closed_at IS NULL AND l.matched_by IS DISTINCT FROM 'person' AND (l.check_id IS NULL OR l.qb_payment_id IS NULL)
      ORDER BY l.txn_date, l.position`,
    [companyId],
  )).rows;
  if (lines.length === 0) return 0;
  const checks = (await tx.query(
    `SELECT c.id, c.check_number AS "checkNumber", c.amount_cents::float8 AS "amountCents", to_char(c.check_date, 'YYYY-MM-DD') AS "checkDate", c.project_id AS "projectId", c.category,
            lower(c.payee) AS payee
       FROM checks c WHERE c.company_id = $1 AND c.check_number <> '' AND NOT EXISTS (SELECT 1 FROM recon_lines x WHERE x.check_id = c.id)
       ORDER BY c.check_date, c.created_at`,
    [companyId],
  )).rows;
  const payments = (await tx.query(
    `SELECT ${PAYMENT_COLUMNS} FROM qb_payments q
      WHERE q.company_id = $1 AND NOT EXISTS (SELECT 1 FROM recon_lines x WHERE x.company_id = q.company_id AND x.qb_payment_id = q.qb_id)`,
    [companyId],
  )).rows;
  const usedChecks = new Set();
  const usedPayments = new Set();
  let made = 0;
  for (const line of lines) {
    const set = {};
    if (!line.checkId && line.checkNumber && line.amountCents < 0) {
      const latest = dayPlus(line.txnDate, EARLY_DAYS);
      const same = checks.filter((c) => !usedChecks.has(c.id) && checkKey(c.checkNumber) === checkKey(line.checkNumber) && c.checkDate <= latest);
      let fits = same.filter((c) => c.amountCents === -line.amountCents);
      // One check entered as several lines (same number and payee) that add up to what the bank paid: the bank line is
      // tied to the first, and the others count as cleared through it (accounting.js SAME_CHECK).
      if (fits.length === 0 && same.length > 1 && new Set(same.map((c) => c.payee)).size === 1 && same.reduce((t, c) => t + c.amountCents, 0) === -line.amountCents) {
        same.forEach((c) => usedChecks.add(c.id));
        fits = [same[0]];
      }
      if (fits.length === 1) {
        usedChecks.add(fits[0].id);
        set.check_id = fits[0].id;
        // The register already says which job and what for.
        if (!line.projectId && fits[0].projectId) set.project_id = fits[0].projectId;
        if (!line.category && fits[0].category) set.category = fits[0].category;
      }
    }
    if (!line.qbPaymentId) {
      const near = (p) => !usedPayments.has(p.id) && p.amountCents === line.amountCents && p.txnDate && daysApart(p.txnDate, line.txnDate) <= DAYS;
      let fits = payments.filter((p) => near(p) && namesPayment(line, p));
      // Money in (owner, 2026-12-11): a bank prints only "Business Deposit", with no payer to recognise, so a deposit
      // matches the payment or deposit in the books with the exact amount within the week, when only one fits and no
      // other open deposit line has that amount in that week. A payment and the deposit QuickBooks made of it are the
      // same money; the deposit is the bank's side of it, so it is the one taken.
      if (fits.length === 0 && line.amountCents > 0) {
        fits = payments.filter((p) => near(p) && (p.kind === 'payment' || p.kind === 'deposit'));
        if (fits.length > 1 && fits.filter((p) => p.kind === 'deposit').length === 1) fits = fits.filter((p) => p.kind === 'deposit');
        const rival = lines.some((o) => o.id !== line.id && !o.qbPaymentId && o.amountCents === line.amountCents && daysApart(o.txnDate, line.txnDate) <= DAYS * 2);
        if (rival) fits = [];
      }
      if (fits.length === 1) {
        usedPayments.add(fits[0].id);
        set.qb_payment_id = fits[0].id;
      }
    }
    const names = Object.keys(set);
    if (names.length === 0) continue;
    made += 1;
    await tx.query(`UPDATE recon_lines SET matched_by = 'auto', ${names.map((n, i) => `${n} = $${i + 2}`).join(', ')} WHERE id = $1`, [line.id, ...Object.values(set)]);
  }
  return made;
}

// A line is settled when the books or the register have it, or a person has said what it was.
export const SETTLED = `(l.check_id IS NOT NULL OR l.qb_payment_id IS NOT NULL OR l.project_id IS NOT NULL OR l.category <> '' OR l.note <> '' OR EXISTS (SELECT 1 FROM recon_line_splits sp WHERE sp.line_id = l.id))`;

const monthStart = (month) => {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw invalid('Choose a month.');
  return `${month}-01`;
};

/** The month's overview: the four totals, each statement with how many lines are still open, and checks not yet at the bank. */
export async function overview(tx, month) {
  const first = monthStart(month);
  const accounts = (await tx.query('SELECT id, name, kind FROM recon_accounts ORDER BY kind, lower(name)')).rows;
  const statements = (await tx.query(
    `SELECT s.id, a.name AS "accountName", a.kind, s.closed_at IS NOT NULL AS closed,
            count(l.id)::int AS lines, count(l.id) FILTER (WHERE NOT ${SETTLED})::int AS open,
            count(l.id) FILTER (WHERE l.check_id IS NOT NULL OR l.qb_payment_id IS NOT NULL)::int AS matched,
            count(l.id) FILTER (WHERE l.qb_payment_id IS NULL AND ${SETTLED})::int AS "notInBooks",
            s.opening_cents::float8 AS "openingCents", s.closing_cents::float8 AS "closingCents",
            COALESCE(sum(l.amount_cents), 0)::float8 AS "netCents", to_char(max(l.txn_date), 'YYYY-MM-DD') AS "lastDay"
       FROM recon_statements s JOIN recon_accounts a ON a.id = s.account_id LEFT JOIN recon_lines l ON l.statement_id = s.id
      WHERE s.month = $1 GROUP BY s.id, a.name, a.kind ORDER BY a.kind, lower(a.name)`,
    [first],
  )).rows;
  // The balance shown on each statement's row (owner, 2026-12-18: "Show Daily Balance here, like tobi"): the
  // statement's closing balance, or its opening balance plus every line (a statement is only saved when opening plus
  // its lines equals closing, addStatement). Null when the statement came with neither balance. Cents.
  for (const st of statements) {
    st.balanceCents = st.closingCents ?? (st.openingCents == null ? null : st.openingCents + st.netCents);
    delete st.netCents;
  }
  // A check is outstanding until a statement line clears it. Only real check numbers: the register also holds "ACH" and the like.
  const outstanding = (await tx.query(
    `SELECT c.id, c.check_number AS "checkNumber", c.payee, to_char(c.check_date, 'YYYY-MM-DD') AS "checkDate", c.amount_cents::float8 AS "amountCents", p.name AS "projectName"
       FROM checks c LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.check_number ~ '^[0-9]+$' AND c.voided_on IS NULL AND c.check_date < ($1::date + interval '1 month')
        -- Not cleared, by the one rule shared with the Money screen (accounting.js CLEARED, written to be fast).
        AND NOT ${CLEARED}
      ORDER BY c.check_date DESC LIMIT 200`,
    [first],
  )).rows;
  const sum = (key) => statements.reduce((total, s) => total + s[key], 0);
  return {
    month,
    accounts,
    statements,
    totals: { lines: sum('lines'), matched: sum('matched'), open: sum('open'), notInBooks: sum('notInBooks'), outstandingCount: outstanding.length, outstandingCents: outstanding.reduce((t, c) => t + c.amountCents, 0) },
    outstanding,
  };
}

/** Adds a bank or card account to upload statements for. */
export async function addAccount(tx, ctx, input) {
  const name = text(input?.name, 60);
  if (!name) throw invalid('Enter a name for the account.');
  if (!['bank', 'card'].includes(input?.kind)) throw invalid('Choose bank or card.');
  if ((await tx.query('SELECT 1 FROM recon_accounts WHERE lower(name) = lower($1)', [name])).rows.length > 0) throw new HttpError(409, 'account_exists', 'There is already an account with that name.');
  const { rows } = await tx.query('INSERT INTO recon_accounts (company_id, name, kind) VALUES ($1, $2, $3) RETURNING id, name, kind', [ctx.companyId, name, input.kind]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'reconcile.account_added', target: name });
  return rows[0];
}

async function needStatement(tx, id) {
  const s = (await tx.query(
    `SELECT s.id, s.account_id AS "accountId", a.name AS "accountName", a.kind, to_char(s.month, 'YYYY-MM') AS month, s.opening_cents::float8 AS "openingCents",
            s.closing_cents::float8 AS "closingCents", s.file_name AS "fileName", s.closed_at IS NOT NULL AS closed
       FROM recon_statements s JOIN recon_accounts a ON a.id = s.account_id WHERE s.id = $1`,
    [id],
  )).rows[0];
  if (!s) throw new HttpError(404, 'statement_not_found', 'This statement no longer exists.');
  return s;
}

/**
 * Stores an uploaded statement's rows and matches them straight away.
 * `rows` is [{ date, description, amountCents, checkNumber }], read from the
 * file in the browser. With both balances given, the rows must explain the
 * change between them, so a half-read file is caught here.
 */
export async function addStatement(tx, ctx, input) {
  const first = monthStart(input?.month);
  if (typeof input?.accountId !== 'string' || !UUID.test(input.accountId) || (await tx.query('SELECT 1 FROM recon_accounts WHERE id = $1', [input.accountId])).rows.length === 0) throw invalid('Choose the account.');
  const rows = Array.isArray(input.rows) ? input.rows : [];
  if (rows.length === 0) throw invalid('No transactions were found in that file.');
  if (rows.length > MAX_ROWS) throw invalid(`A statement can hold up to ${MAX_ROWS} lines.`);
  const clean = rows.map((r) => {
    if (!isDate(r?.date) || !isCents(r?.amountCents) || r.amountCents === 0) throw invalid('A line in that file has no date or amount.');
    return { date: r.date, description: text(r.description, 300) || 'No description', amountCents: r.amountCents, checkNumber: text(r.checkNumber, 20) };
  });
  const balance = (value) => {
    if (value === null || value === undefined || value === '') return null;
    if (!isCents(value)) throw invalid('Enter the balances as numbers.');
    return value;
  };
  const [opening, closing] = [balance(input.openingCents), balance(input.closingCents)];
  if (opening !== null && closing !== null && opening + clean.reduce((sum, r) => sum + r.amountCents, 0) !== closing) {
    throw invalid('The lines in that file do not add up to the closing balance. Check the balances, or that the whole statement was read.');
  }
  if ((await tx.query('SELECT 1 FROM recon_statements WHERE account_id = $1 AND month = $2', [input.accountId, first])).rows.length > 0) {
    throw new HttpError(409, 'statement_exists', 'That month is already uploaded for this account. Remove it first to upload it again.');
  }
  const id = (await tx.query(
    'INSERT INTO recon_statements (company_id, account_id, month, opening_cents, closing_cents, file_name, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [ctx.companyId, input.accountId, first, opening, closing, text(input.fileName, 200), ctx.userId],
  )).rows[0].id;
  for (const [i, r] of clean.entries()) {
    await tx.query('INSERT INTO recon_lines (company_id, statement_id, position, txn_date, description, amount_cents, check_number) VALUES ($1, $2, $3, $4, $5, $6, $7)', [ctx.companyId, id, i, r.date, r.description, r.amountCents, r.checkNumber]);
  }
  const matched = await autoMatch(tx, ctx.companyId);
  await labelLikeBefore(tx, ctx.companyId);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'reconcile.statement_added', target: `${input.month}: ${clean.length} lines` });
  return { id, lines: clean.length, matched };
}

// Offered for money that is not a job's spending, beside the QuickBooks categories (owner's answers, 2026-12-11).
export const HOUSE_CATEGORIES = ['Card payment', 'Loan payment', 'Account verification', 'Bank charges', 'Utilities', 'Internet', 'Subscriptions', 'Professional fees', 'Transfer', 'Owner draw'];

// Payments to a credit card are moving money to the card, not spending: what was bought is counted from the card's
// own ledger (src/services/ledger.js), so the bank line is only explained, never counted again.
const CARD_PAYMENT = /\b(AMEX\s*E?PAYMENT|AMERICAN EXPRESS|CAPITAL ONE|CHASE CREDIT|CITI ?CARD|DISCOVER (E-?)?PAYMENT|BARCLAYCARD|WELLS FARGO CARD)\b/i;
/** A line's payee words with numbers dropped: "ACH PMT AMEX EPAYMENT CCD" -> "achpmtamex". */
export const payeeKey = (description) => String(description ?? '').toLowerCase().replace(/[0-9#*]+/g, ' ').split(/\s+/).filter(Boolean).slice(0, 3).join('');

/**
 * Explains statement lines the books do not have, the way the company explained the same payee before (owner,
 * 2026-12-11: "the AMEX payment", "the AgWest loan payment for Brimhall"): a line with no match and no answer takes
 * the category and note of the latest explained line with the same payee words and the same direction of money.
 * Card payments to well-known issuers are "Card payment" even the first time. Checks are left alone (each is its
 * own payee), and nothing a person has answered or matched is touched.
 */
export async function labelLikeBefore(tx, companyId) {
  const open = (await tx.query(
    `SELECT l.id, l.description, l.amount_cents::float8 AS amount FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id
      WHERE l.company_id = $1 AND s.closed_at IS NULL AND l.check_number = '' AND l.check_id IS NULL AND l.qb_payment_id IS NULL
        AND l.project_id IS NULL AND l.category = '' AND l.note = '' AND l.matched_by IS DISTINCT FROM 'person'
        AND NOT EXISTS (SELECT 1 FROM recon_line_splits sp WHERE sp.line_id = l.id)`,
    [companyId],
  )).rows;
  if (open.length === 0) return 0;
  const known = (await tx.query(
    `SELECT l.description, l.amount_cents::float8 AS amount, l.category, l.note FROM recon_lines l
      WHERE l.company_id = $1 AND l.category <> '' AND l.check_number = '' ORDER BY l.txn_date DESC`,
    [companyId],
  )).rows;
  const answer = new Map();
  for (const k of known) {
    const key = `${payeeKey(k.description)}|${Math.sign(k.amount)}`;
    if (!answer.has(key)) answer.set(key, { category: k.category, note: k.note });
  }
  let labelled = 0;
  for (const line of open) {
    const found = answer.get(`${payeeKey(line.description)}|${Math.sign(line.amount)}`)
      ?? (line.amount < 0 && CARD_PAYMENT.test(line.description) ? { category: 'Card payment', note: '' } : null);
    if (!found) continue;
    await tx.query("UPDATE recon_lines SET category = $2, note = $3 WHERE id = $1 AND category = '' AND note = ''", [line.id, found.category, found.note]);
    labelled += 1;
  }
  return labelled;
}

/**
 * Labels a card's statement lines from the card ledger (owner, 2026-12-16: "label the AMEX lines with jobs like
 * before"). The spreadsheet's AMEX tab (card_charges, copied in by src/services/sheets.js) already says which job each
 * charge was for, or what it was (Fuel, Meal, Subscription...). A card line takes the job, or that word as its
 * category, from the ledger row with the same amount within 4 days (the bank's posting day can trail the charge), the
 * nearest day first, each ledger row used once. Payments to the card ("PAYMENT - THANK YOU") are "Card payment".
 * A line already tied to a QuickBooks purchase (autoMatch) keeps that match and still gets the job: the ledger's, or
 * else the job the QuickBooks purchase carries. Only card accounts; lines with a job, category, note, check or split,
 * or answered by a person, are left as they are. Card lines are negative for a charge; the ledger's are positive.
 */
export async function labelFromCardLedger(tx, companyId) {
  const lines = (await tx.query(
    `SELECT l.id, to_char(l.txn_date, 'YYYY-MM-DD') AS day, l.description, l.amount_cents::float8 AS amount,
            q.project_id AS "qbProjectId", COALESCE(q.category, '') AS "qbCategory",
            (l.project_id IS NULL AND l.category = '' AND l.note = '' AND l.check_id IS NULL
              AND l.matched_by IS DISTINCT FROM 'person' AND NOT EXISTS (SELECT 1 FROM recon_line_splits sp WHERE sp.line_id = l.id)) AS open
       FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id JOIN recon_accounts a ON a.id = s.account_id
       LEFT JOIN qb_payments q ON q.company_id = l.company_id AND q.qb_id = l.qb_payment_id
      WHERE l.company_id = $1 AND a.kind = 'card' AND s.closed_at IS NULL
      ORDER BY l.txn_date, l.position`,
    [companyId],
  )).rows;
  if (!lines.some((l) => l.open)) return 0;
  const charges = (await tx.query(
    `SELECT id, to_char(charge_date, 'YYYY-MM-DD') AS day, description, category, project_text AS "projectText", project_id AS "projectId", amount_cents::float8 AS cents
       FROM card_charges WHERE company_id = $1`,
    [companyId],
  )).rows;
  const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
  const words = (t) => new Set(String(t).toLowerCase().match(/[a-z]{3,}/g) ?? []);
  const alike = (a, b) => { const w = words(b); return [...words(a)].filter((x) => w.has(x)).length; };
  const used = new Set();
  const pick = (line) => {
    const near = charges.filter((c) => !used.has(c.id) && c.cents === -line.amount && days(c.day, line.day) <= 4);
    near.sort((x, y) => days(x.day, line.day) - days(y.day, line.day) || alike(y.description, line.description) - alike(x.description, line.description));
    if (near[0]) used.add(near[0].id);
    return near[0] ?? null;
  };
  // Lines already explained keep their ledger row first, so a repeated charge is never given to two lines.
  for (const line of lines) if (!line.open) pick(line);
  let labelled = 0;
  for (const line of lines.filter((l) => l.open)) {
    const set = line.amount > 0 && /payment|thank you|autopay/i.test(line.description) ? { project_id: null, category: 'Card payment' } : null;
    const charge = set ? null : pick(line);
    const label = set
      ?? (charge && (charge.projectId ? { project_id: charge.projectId, category: charge.category } : { project_id: null, category: charge.projectText || charge.category }))
      ?? (line.qbProjectId ? { project_id: line.qbProjectId, category: line.qbCategory } : null);
    if (!label || (!label.project_id && !label.category)) continue;
    await tx.query(
      `UPDATE recon_lines SET project_id = $2, category = $3, matched_by = 'auto'
        WHERE id = $1 AND project_id IS NULL AND category = '' AND note = '' AND matched_by IS DISTINCT FROM 'person'`,
      [line.id, label.project_id, String(label.category ?? '').slice(0, 80)],
    );
    labelled += 1;
  }
  return labelled;
}

/**
 * One statement with its lines. Each line carries what it was matched to; a
 * line with no QuickBooks match also carries the candidates a person may
 * pick from (same amount, within the date window, not used elsewhere).
 */
export async function getStatement(tx, id) {
  const statement = await needStatement(tx, id);
  const lines = (await tx.query(
    `SELECT ${LINE_COLUMNS}, p.name AS "projectName",
            c.check_number AS "registerNumber", c.payee AS "registerPayee",
            q.payee AS "qbPayee", q.kind AS "qbKind", q.category AS "qbCategory", qp.name AS "qbProjectName"
       FROM recon_lines l
       LEFT JOIN projects p ON p.id = l.project_id
       LEFT JOIN checks c ON c.id = l.check_id
       LEFT JOIN qb_payments q ON q.company_id = l.company_id AND q.qb_id = l.qb_payment_id
       LEFT JOIN projects qp ON qp.id = q.project_id
      WHERE l.statement_id = $1 ORDER BY l.position`,
    [id],
  )).rows;
  const free = (await tx.query(
    `SELECT ${PAYMENT_COLUMNS} FROM qb_payments q
      WHERE NOT EXISTS (SELECT 1 FROM recon_lines x WHERE x.company_id = q.company_id AND x.qb_payment_id = q.qb_id)
        AND q.amount_cents = ANY($1::bigint[])`,
    [[...new Set(lines.filter((l) => !l.qbPaymentId).map((l) => l.amountCents))]],
  )).rows;
  // A line split across jobs (0067): [{ projectId, jobName, cents }], or none.
  const splits = await lineSplits(tx, lines.map((l) => l.id));
  for (const line of lines) {
    line.candidates = line.qbPaymentId ? [] : free.filter((q) => q.amountCents === line.amountCents && q.txnDate && daysApart(q.txnDate, line.txnDate) <= DAYS).slice(0, 5);
    line.splits = splits.get(line.id) ?? [];
  }
  return { ...statement, lines };
}

/**
 * A person's decision on one line: which job, what for, a note, and which
 * QuickBooks payment it is (or none). The line is then left alone by
 * automatic matching. Not on a closed statement.
 */
export async function setLine(tx, ctx, id, input) {
  const line = (await tx.query(
    `SELECT l.id, l.statement_id, l.amount_cents::float8 AS "amountCents", to_char(l.txn_date, 'YYYY-MM-DD') AS "txnDate", s.closed_at IS NOT NULL AS closed
       FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id WHERE l.id = $1`,
    [id],
  )).rows[0];
  if (!line) throw new HttpError(404, 'line_not_found', 'This line no longer exists.');
  if (line.closed) throw new HttpError(409, 'statement_closed', 'This statement is closed. Reopen it to make changes.');
  const set = { matched_by: 'person' };
  if (input?.projectId !== undefined) {
    const projectId = input.projectId || null;
    if (projectId !== null && (typeof projectId !== 'string' || !UUID.test(projectId) || (await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0)) throw invalid('Choose one of your jobs.');
    set.project_id = projectId;
  }
  // Split across jobs (owner, 2026-12-14): [{ projectId, amountCents }], two or more, adding up to the line exactly.
  // It replaces any single job; choosing a single job (or an empty list) removes the split.
  let splits = null;
  if (input?.splits !== undefined) {
    const parts = Array.isArray(input.splits) ? input.splits : [];
    if (parts.length === 1 || parts.length > 20) throw invalid('Split between two or more jobs.');
    for (const part of parts) {
      if (typeof part?.projectId !== 'string' || !UUID.test(part.projectId) || (await tx.query('SELECT 1 FROM projects WHERE id = $1', [part.projectId])).rows.length === 0) throw invalid('Choose one of your jobs for each part.');
      // Each share has the line's sign (a deposit's shares are money in) and is whole cents.
      if (!Number.isInteger(part.amountCents) || part.amountCents === 0 || Math.sign(part.amountCents) !== Math.sign(line.amountCents)) throw invalid('Enter an amount for each job.');
    }
    if (parts.length > 0 && parts.reduce((t, p) => t + p.amountCents, 0) !== line.amountCents) throw invalid('The parts must add up to the deposit exactly.');
    splits = parts;
    // A split replaces the single job; an empty list only removes the split (the job sent beside it stays).
    if (parts.length > 0) set.project_id = null;
  } else if (set.project_id) {
    splits = [];
  }
  if (input?.category !== undefined) set.category = text(input.category, 80);
  if (input?.note !== undefined) set.note = text(input.note, 200);
  if (input?.qbPaymentId !== undefined) {
    const qbId = input.qbPaymentId || null;
    if (qbId !== null) {
      // The same test as the automatic pass, except that a person may vouch for the payee.
      const q = (await tx.query(`SELECT q.amount_cents::float8 AS "amountCents", to_char(q.txn_date, 'YYYY-MM-DD') AS "txnDate" FROM qb_payments q WHERE q.qb_id = $1`, [String(qbId)])).rows[0];
      if (!q || q.amountCents !== line.amountCents || !q.txnDate || daysApart(q.txnDate, line.txnDate) > DAYS) throw invalid('That QuickBooks payment does not fit this line.');
      if ((await tx.query('SELECT 1 FROM recon_lines WHERE qb_payment_id = $1 AND id <> $2', [String(qbId), id])).rows.length > 0) throw new HttpError(409, 'payment_used', 'That QuickBooks payment is already matched to another line.');
    }
    set.qb_payment_id = qbId === null ? null : String(qbId);
  }
  if (input?.checkId === null) set.check_id = null;
  const names = Object.keys(set);
  await tx.query(`UPDATE recon_lines SET ${names.map((n, i) => `${n} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(set)]);
  if (splits) {
    await tx.query('DELETE FROM recon_line_splits WHERE line_id = $1', [id]);
    for (const [position, part] of splits.entries()) {
      await tx.query('INSERT INTO recon_line_splits (company_id, line_id, project_id, amount_cents, position) VALUES ($1, $2, $3, $4, $5)', [ctx.companyId, id, part.projectId, part.amountCents, position]);
    }
    if (splits.length > 0) names.push('splits');
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'reconcile.line_changed', target: id, detail: { fields: names.filter((n) => n !== 'matched_by') } });
}

/** Closes a statement (only when every line is settled) or reopens it. */
export async function setClosed(tx, ctx, id, closed) {
  const statement = await needStatement(tx, id);
  if (closed) {
    const open = (await tx.query(`SELECT count(*)::int AS n FROM recon_lines l WHERE l.statement_id = $1 AND NOT ${SETTLED}`, [id])).rows[0].n;
    if (open > 0) throw new HttpError(409, 'lines_open', `${open} ${open === 1 ? 'line is' : 'lines are'} still open.`);
  }
  await tx.query('UPDATE recon_statements SET closed_at = $2, closed_by = $3 WHERE id = $1', [id, closed ? new Date().toISOString() : null, closed ? ctx.userId : null]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: closed ? 'reconcile.statement_closed' : 'reconcile.statement_reopened', target: `${statement.accountName} ${statement.month}` });
}

/** Removes an open statement and its lines (to upload it again). */
export async function removeStatement(tx, ctx, id) {
  const statement = await needStatement(tx, id);
  if (statement.closed) throw new HttpError(409, 'statement_closed', 'This statement is closed. Reopen it to remove it.');
  await tx.query('DELETE FROM recon_statements WHERE id = $1', [id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'reconcile.statement_removed', target: `${statement.accountName} ${statement.month}` });
}
