// src/services/ledger.js
// One list of all money that went out, each dollar counted once. Serves
// GET /api/reports/money-out in src/app.js for the "Money out" screen
// (moneyOutScreen in public/app.js).
// Read-only. Reads: labor_lines and card_charges (the spreadsheet's ledger
// tabs, 0042), checks (the register), project_costs (typed on a job),
// subcontract_payments (payments to subs, 0074; see countOnce) and qb_costs
// (the QuickBooks copy).
//
// Business rules (decided by the owner, 2026-12-06):
//   * The spreadsheet is the truth. Where the spreadsheet and QuickBooks hold
//     the same payment, the spreadsheet row is the one counted and the
//     QuickBooks line is left out; the row only says "in QuickBooks".
//   * The same payment can be written in up to three places: the labor
//     ledger, the check register and QuickBooks. It is counted once:
//       - A register check and a QuickBooks check are the same payment when
//         the job and the amount agree and the days are within 5 (the rule
//         the job's Profit card already uses, src/services/checks.js).
//       - A card charge and a QuickBooks card line are the same when the
//         amount agrees and the days are within 5 (same job preferred).
//       - Labor: the labor ledger is the one record of what crew were paid.
//         From the ledger's first day on, a register check whose category
//         says labor, and a QuickBooks check or cash line booked to a Labor
//         account, are payments of ledger lines and are not counted again.
//         (Pairing each line with its check by name and amount was tried on
//         the real books and failed: one check often pays several people, and
//         QuickBooks splits a check across jobs. So the rule is by category.)
//       - A QuickBooks bill (a vendor's invoice entered to pay later) and the
//         register check or card charge that paid it are the same payment
//         (owner, 2026-12-13: California Air Systems, Nor-Cal Fire, JDS and
//         others counted twice on UPS 8157). They match when the check or
//         charge equals the bill's total (all its lines added up: one check
//         often pays a bill split over several lines), is dated from 5 days
//         before the bill to 60 days after it, and is on the same job or to
//         the same vendor (first word of the name). The check or charge is
//         counted; the bill's lines are not.
//       - A register check not filed under labor (for example "Payroll
//         Expense" or "Trash") that pays a labor-ledger line: same person
//         (same last name and first letter: "Mitesh"/"Mistesh Mistry"), same
//         amount, within 14 days. The ledger line is counted, the check not.
//       - The same for a QuickBooks check or cash line not booked to Labor
//         (owner, 2026-12-13: travel on a paycheck, booked as "Travel", is a
//         part-day line on the labor sheet): same person, amount, within 14
//         days. The ledger line is counted, the QuickBooks line not.
//     Pairs are made one to one, so two equal payments stay two.
//   * What is left of QuickBooks (bills, lines never written in the sheet) is
//     real spending too and is counted, marked as QuickBooks only.
//   * Flags, for the "To look at" list. They never change what is counted:
//       nojob       no job, and not an overhead bucket of the card ledger nor a check filed under a company
//                   running cost (company-expense.js). When the
//                   sheet names a job Metivo does not have ("UPS9999"), the row
//                   carries that name as jobText so the screen can list them.
//       nocategory  nothing says what it was for
//       noreceipt   a card charge the sheet marks as having no receipt
//       duplicate   still alike another payment after counting once (markDuplicates): `twin` names it;
//                   a person can clear the pair as "not a duplicate" (money_reviews, 0066)
//   * A voided check (0066) counts nowhere.
//   * Amounts are whole US cents. A card credit is negative. Days are
//     calendar days ("2026-01-14"), no time zone.
//
// Security: money and pay. The route needs financials.view and row-level
// security checks it again; nothing here names another company.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { isCompanyExpense } from './company-expense.js';

const DAY = (column) => `to_char(${column}, 'YYYY-MM-DD')`;
const DAY_MS = 86400000;
const daysApart = (a, b) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
/** Category names differ between the sheet's tabs and QuickBooks; the common ones are brought to one spelling. */
const CATEGORY = new Map([['material', 'Materials'], ['materials', 'Materials'], ['supplies', 'Materials'], ['job materials', 'Materials'], ['labor', 'Labor'], ['labour', 'Labor'], ['fuel', 'Fuel'], ['gas', 'Fuel'], ['meal', 'Meals'], ['meals', 'Meals'], ['lodging', 'Lodging'], ['hotel', 'Lodging'], ['permit', 'Permits'], ['permits', 'Permits'], ['subscription', 'Subscriptions'], ['subscriptions', 'Subscriptions'], ['tools', 'Tools'], ['tool', 'Tools'], ['subcontractor', 'Subcontractors'], ['subcontractors', 'Subcontractors']]);
export const tidyCategory = (text) => { const raw = String(text ?? '').replace(/\s+/g, ' ').trim(); return CATEGORY.get(raw.toLowerCase()) ?? raw; };

/**
 * A card statement line as a merchant's name: "THE HOME DEPOT #0653SANTA CLARITA CA"
 * and "THE HOME DEPOT 1064 BAKERSFIELD CA" are both "HOME DEPOT". The statement runs
 * the merchant, a store number and the city together, so the name is what comes
 * before the first digit, at most two words.
 */
export function merchantOf(description) {
  const text = String(description ?? '').toUpperCase().replace(/^\(PC\)\s*\d*\s*/, '').replace(/^[A-Z]{2,3}\s*\*\s*/, '').replace(/^THE\s+/, '');
  const head = text.split(/[#\d*]/)[0].replace(/[^A-Z&'. -]/g, ' ').replace(/\s+/g, ' ').trim();
  return (head.split(' ').slice(0, 2).join(' ') || text.trim()).slice(0, 40);
}

/**
 * Counts every payment once (see the rules at the top).
 * @param data {{ labor, cards, checks, costs, books }} rows as moneyOut reads them
 * @returns {{ rows: object[], books: boolean }} books = whether QuickBooks holds anything to compare with
 */
export function countOnce({ labor, cards, checks, costs, books, subs = [] }) {
  const hasBooks = books.length > 0;
  const freeBooks = new Set(books);
  const take = (test) => { for (const b of freeBooks) if (test(b)) { freeBooks.delete(b); return b; } return null; };

  // Register checks against QuickBooks checks: same job, same amount, within 5 days.
  // qb: the QuickBooks entry a payment was matched to, so the screen can open it there.
  for (const k of checks) { const m = k.projectId ? take((b) => b.kind === 'check' && b.projectId === k.projectId && b.amountCents === k.amountCents && b.date && daysApart(b.date, k.date) <= 5) : null; k.inBooks = Boolean(m); k.qb = m?.id ?? null; }

  // Bills: a register check or card charge that paid a QuickBooks bill (see the rules at the top).
  const word = (text) => String(text ?? '').toLowerCase().replace(/^the\s+/, '').match(/[a-z0-9]+/)?.[0] ?? '';
  const billGroups = new Map();
  for (const b of freeBooks) {
    if (b.kind !== 'bill') continue;
    const key = String(b.id).split(':').slice(0, 2).join(':');
    const g = billGroups.get(key) ?? { lines: [], total: 0, date: b.date, vendor: b.vendor, jobs: new Set() };
    g.lines.push(b); g.total += b.amountCents; g.jobs.add(b.projectId);
    if (b.date && (!g.date || b.date < g.date)) g.date = b.date;
    billGroups.set(key, g);
  }
  const payBill = (p, name) => {
    let best = null;
    for (const [key, g] of billGroups) {
      if (g.total !== p.amountCents || !g.date || !p.date) continue;
      const after = (Date.parse(`${p.date}T00:00:00Z`) - Date.parse(`${g.date}T00:00:00Z`)) / DAY_MS;
      if (after < -5 || after > 60) continue;
      const sameJob = Boolean(p.projectId) && g.jobs.has(p.projectId);
      if (!sameJob && !(word(name) && word(name) === word(g.vendor))) continue;
      const score = (sameJob ? 0 : 1000) + Math.abs(after);
      if (!best || score < best.score) best = { key, g, score };
    }
    if (!best) return null;
    billGroups.delete(best.key);
    for (const line of best.g.lines) freeBooks.delete(line);
    return best.g.lines[0].id;
  };

  // Labor: the ledger's lines are what is counted. From its first day on, labor checks in the
  // register and labor check/cash lines in QuickBooks are the payments of those lines.
  const laborStart = labor.reduce((min, l) => (min === null || l.date < min ? l.date : min), null);
  // Same person on the sheet and on a check: first letter + last name ("Mitesh"/"Mistesh Mistry"); one name alone is too loose.
  const person = (name) => { const parts = String(name ?? '').toLowerCase().match(/[a-z]+/g) ?? []; return parts.length >= 2 ? `${parts[0][0]} ${parts.at(-1)}` : ''; };
  const crew = new Set(labor.map((l) => person(l.person)).filter(Boolean));
  // A labor payment: filed under Labor, or a payroll / salary / wage payment to someone on the labor sheet (owner,
  // 2026-12-13: the UPS 1450 crew checks were filed as "Payroll Expense" and counted again beside the sheet). Payroll
  // to someone who is not on the sheet (the owner's own pay) is not labor here and is counted.
  const paysLabor = (category, date, payee) => {
    if (laborStart === null || !date || date < laborStart) return false;
    const what = String(category ?? '').trim();
    return /^labou?r\b/i.test(what) || (/payroll|salar|wage/i.test(what) && crew.has(person(payee)));
  };
  const freeChecks = new Set(checks.filter((k) => !paysLabor(k.category, k.date, k.payee)));
  // A check filed under another category that pays one labor-ledger line: same person, amount, within 14 days.
  const freeLabor = new Set(labor);
  for (const k of [...freeChecks]) {
    const who = person(k.payee);
    if (!who) continue;
    const line = [...freeLabor].find((l) => l.amountCents === k.amountCents && person(l.person) === who && l.date && k.date && daysApart(l.date, k.date) <= 14);
    if (line) { freeLabor.delete(line); freeChecks.delete(k); }
  }
  // QuickBooks check or cash lines to a person on the labor sheet that pay one of their lines (Travel on a paycheck).
  const laborForBooks = new Set(labor);
  for (const b of [...freeBooks]) {
    if (b.kind !== 'check' && b.kind !== 'cash') continue;
    const who = person(b.vendor);
    if (!who) continue;
    const line = [...laborForBooks].find((l) => l.amountCents === b.amountCents && person(l.person) === who && l.date && b.date && daysApart(l.date, b.date) <= 14);
    if (line) { laborForBooks.delete(line); freeBooks.delete(b); }
  }
  // Checks still counted (not labor) that paid a QuickBooks bill.
  for (const k of freeChecks) if (!k.inBooks) { const bill = payBill(k, k.payee); if (bill) { k.inBooks = true; k.qb = bill; } }
  for (const b of [...freeBooks]) if ((b.kind === 'check' || b.kind === 'cash') && paysLabor(b.category, b.date, b.vendor)) freeBooks.delete(b);

  // Payments to subs (src/services/subpay.js, owner 2026-12-21). The same money is often also a check in the register
  // or a line in QuickBooks, so a sub payment is counted only when neither already counts it:
  //   * a register check still counted on the same job, same amount, within 5 days (and the same check number when
  //     both have one) is that payment: the check stays, the sub payment is not counted again;
  //   * otherwise a QuickBooks check or cash line (same job, amount, 5 days) or bill (as for register checks) marks it
  //     as in the books, and the QuickBooks line is not counted on its own.
  const checkFor = new Set([...freeChecks]);
  const freeSubs = [];
  for (const sp of subs) {
    const ref = String(sp.reference ?? '').trim();
    const k = sp.projectId ? [...checkFor].find((x) => x.projectId === sp.projectId && x.amountCents === sp.amountCents && x.date && sp.date && daysApart(x.date, sp.date) <= 5
      && (!ref || !x.checkNumber || String(x.checkNumber).trim() === ref)) : null;
    if (k) { checkFor.delete(k); continue; }
    const m = sp.projectId ? take((b) => (b.kind === 'check' || b.kind === 'cash') && b.projectId === sp.projectId && b.amountCents === sp.amountCents && b.date && daysApart(b.date, sp.date) <= 5) : null;
    sp.qb = m?.id ?? payBill(sp, sp.subName);
    sp.inBooks = Boolean(sp.qb);
    freeSubs.push(sp);
  }

  // Card charges against QuickBooks card lines: same amount within 5 days, the same job first.
  for (const c of cards) {
    const near = (b) => b.kind === 'card' && b.amountCents === c.amountCents && b.date && daysApart(b.date, c.date) <= 5;
    const m = take((b) => near(b) && b.projectId === c.projectId) ?? take(near);
    c.qb = m?.id ?? payBill(c, merchantOf(c.description));
    c.inBooks = Boolean(c.qb);
  }

  const row = (source, r, more) => ({ source, id: r.id, date: r.date, projectId: r.projectId ?? null, amountCents: r.amountCents, category: tidyCategory(r.category), ...more, inBooks: hasBooks && !more.noBooksTag ? Boolean(more.inBooks) : null, qb: more.qb ?? null, flags: more.flags.filter(Boolean) });
  const rows = [
    ...labor.map((l) => row('labor', l, {
      title: l.person,
      who: l.person,
      detail: [l.days ? `${l.days} ${l.days === 1 ? 'day' : 'days'}` : '', l.rateCents && l.days ? `$${Math.round(l.rateCents / 100).toLocaleString('en-US')} a day` : ''].filter(Boolean).join(' · '),
      days: l.days ?? 0,
      // A labor line is not compared with QuickBooks one by one (see the rules at the top), so it carries no QuickBooks tag.
      noBooksTag: true,
      // The job as the sheet writes it; shown when Metivo has no job by that number.
      jobText: l.projectId ? '' : l.location,
      flags: [!l.projectId && 'nojob', !l.category && 'nocategory'],
    })),
    ...cards.map((c) => row('card', c, {
      title: c.description,
      who: merchantOf(c.description),
      detail: 'Card',
      jobText: c.projectId || !/\d/.test(c.projectText ?? '') ? '' : c.projectText,
      inBooks: c.inBooks,
      qb: c.qb,
      // A bucket written in the Project # cell ("Subscription", "Tools") is overhead on purpose; it also names the category when none is written.
      category: tidyCategory(c.category || (c.projectText && !/\d/.test(c.projectText) ? c.projectText : '')),
      flags: [!c.projectId && (!c.projectText || /\d/.test(c.projectText)) && 'nojob', !c.category && !(c.projectText && !/\d/.test(c.projectText)) && 'nocategory', !c.hasReceipt && c.amountCents > 0 && 'noreceipt'],
    })),
    // A labor check is already counted through the ledger's lines.
    ...checks.filter((k) => freeChecks.has(k)).map((k) => row('check', k, {
      title: k.payee,
      who: k.payee,
      detail: k.checkNumber ? `Check ${k.checkNumber}` : 'Check',
      checkNumber: k.checkNumber ?? '',
      inBooks: k.inBooks,
      qb: k.qb,
      // A company running cost (payroll tax, rent…) has no job on purpose (company-expense.js).
      flags: [!k.projectId && !isCompanyExpense(k.category) && 'nojob', !k.category && 'nocategory'],
    })),
    ...freeSubs.map((sp) => row('sub', sp, { title: sp.subName, who: sp.subName, subcontractId: sp.subcontractId, detail: [sp.release ? 'Retainage paid to sub' : 'Sub payment', sp.reference && `${sp.method === 'check' ? 'Check ' : ''}${sp.reference}`].filter(Boolean).join(' · '), category: 'Subcontractors', inBooks: sp.inBooks, qb: sp.qb, flags: [] })),
    ...costs.map((c) => row('cost', c, { title: c.title, paidBy: c.paidBy ?? '', who: c.paidBy || c.title, detail: c.paidBy ? `Paid by ${c.paidBy}` : 'Typed on the job', category: 'Job costs', inBooks: false, flags: [] })),
    ...[...freeBooks].map((b) => row('books', b, { title: b.vendor || b.category, who: b.vendor || b.category, detail: 'QuickBooks only', inBooks: true, qb: b.id, flags: [!b.category && 'nocategory'] })),
  ];
  return { rows, books: hasBooks };
}

// --- Possible duplicates (owner, 2026-12-13) -------------------------------------------------------------------
// After counting once, two payments that are still alike are flagged for a person to look at: same job, same amount
// ($50 or more), within 30 days, and either from two different records (a check and a labor line, a bill and a card
// charge) or from the same record to the same payee. Same-record card pairs are left out on purpose: several hotel
// rooms on one night and charge/refund pairs are normal. A pair a person marked "not a duplicate" (money_reviews)
// never comes back. Flags never change what is counted.

const DUP_MIN_CENTS = 5000;
const DUP_DAYS = 30;
const norm = (text) => String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** A payment's name that survives the sheet re-reading the labor and AMEX tabs (their rows get new ids each read). */
export const rowKey = (r) => (r.source === 'labor' || r.source === 'card'
  ? `${r.source}:${r.date}:${norm(r.who)}:${Math.round(r.amountCents)}`
  : `${r.source}:${r.id}`);
/** The two payments of a pair, in a fixed order. */
export const pairKey = (a, b) => [rowKey(a), rowKey(b)].sort().join('|');

/**
 * Adds the "duplicate" flag, and `twin` (the other payment), to pairs that look like one payment twice. Pure.
 * One to one, nearest date first, so three alike payments make one pair and leave the third alone.
 * @param rows rows from countOnce; @param reviewed Set of pair keys a person cleared
 */
export function markDuplicates(rows, reviewed = new Set()) {
  const groups = new Map();
  for (const r of rows) {
    if (!r.projectId || !r.date || Math.abs(r.amountCents) < DUP_MIN_CENTS) continue;
    const k = `${r.projectId}|${Math.round(r.amountCents)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const pairs = [];
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]; const b = list[j];
        const apart = daysApart(a.date, b.date);
        if (apart > DUP_DAYS) continue;
        const alike = a.source !== b.source || (a.source !== 'card' && norm(a.who) === norm(b.who));
        if (alike && !reviewed.has(pairKey(a, b))) pairs.push([apart, a, b]);
      }
    }
    const used = new Set();
    for (const [, a, b] of pairs.sort((x, y) => x[0] - y[0])) {
      if (used.has(a) || used.has(b)) continue;
      used.add(a); used.add(b);
      const twin = (o) => ({ pair: pairKey(a, b), source: o.source, date: o.date, title: o.title, detail: o.detail, amountCents: o.amountCents });
      a.flags.push('duplicate'); a.twin = twin(b);
      b.flags.push('duplicate'); b.twin = twin(a);
    }
  }
  return rows;
}

// --- Pairs cleared as "not a duplicate" ---------------------------------------------------------------------------

const money = (cents) => `$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const SOURCE_WORDS = { labor: 'Labor Ledger', card: 'AMEX', check: 'Check', cost: 'Typed on job', sub: 'Sub payment', books: 'QuickBooks' };
const describe = (r) => `${SOURCE_WORDS[r.source] ?? r.source} ${r.date} ${r.title ?? ''} ${money(r.amountCents)}`.replace(/\s+/g, ' ').trim();

/** Every cleared pair, newest first, with who cleared it. */
export async function listReviews(tx) {
  return (await tx.query(
    `SELECT r.id, r.pair_key AS pair, r.note, r.summary, to_char(r.reviewed_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "reviewedOn",
            COALESCE(NULLIF(u.full_name, ''), u.email) AS "reviewedBy"
       FROM money_reviews r LEFT JOIN users u ON u.id = r.reviewed_by ORDER BY r.reviewed_at DESC`,
  )).rows;
}

/**
 * Clears a flagged pair as "not a duplicate", with a short note. Only a pair Money out flags right now can be cleared,
 * so a typed-in key can never hide payments nobody looked at. The summary keeps what the two payments were.
 */
export async function addReview(tx, ctx, { pair, note }) {
  if (typeof pair !== 'string' || pair.length > 600) throw new HttpError(400, 'invalid_review', 'Choose a flagged pair.');
  const text = String(note ?? '').replace(/\s+/g, ' ').trim();
  if (text.length > 500) throw new HttpError(400, 'invalid_review', 'Keep the note under 500 characters.');
  const { rows } = await moneyOut(tx);
  const one = rows.find((r) => r.twin?.pair === pair);
  if (!one) throw new HttpError(404, 'pair_not_found', 'That pair is no longer flagged. Open Money out again.');
  const summary = `${describe(one)} and ${describe(one.twin)}`.slice(0, 500);
  const saved = (await tx.query(
    `INSERT INTO money_reviews (company_id, pair_key, note, summary, reviewed_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, pair_key) DO UPDATE SET note = EXCLUDED.note RETURNING id`,
    [ctx.companyId, pair, text, summary, ctx.userId],
  )).rows[0];
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'money.not_duplicate', target: summary.slice(0, 200) });
  return { id: saved.id, pair, note: text, summary };
}

/** Undoes a cleared pair, so it is flagged again. */
export async function removeReview(tx, ctx, id) {
  const gone = (await tx.query('DELETE FROM money_reviews WHERE id = $1 RETURNING summary', [id])).rows[0];
  if (!gone) throw new HttpError(404, 'review_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'money.duplicate_reopened', target: gone.summary.slice(0, 200) });
}

/** Every payment the caller may see, counted once, with possible duplicates flagged. Voided checks count nowhere. */
export async function moneyOut(tx) {
  const rows = async (sql) => (await tx.query(sql)).rows;
  const [labor, cards, checks, costs, books, subs] = await Promise.all([
    rows(`SELECT l.id, ${DAY('l.work_date')} AS date, ${DAY('l.pay_date')} AS "payDate", l.person, l.rate_cents::float8 AS "rateCents", l.days::float8 AS days,
                 l.paid_cents::float8 AS "amountCents", l.project_id AS "projectId", l.category, l.location
            FROM labor_lines l ORDER BY l.work_date, l.created_at`),
    rows(`SELECT c.id, ${DAY('c.charge_date')} AS date, c.description, c.category, c.project_text AS "projectText", c.has_receipt AS "hasReceipt",
                 c.amount_cents::float8 AS "amountCents", c.project_id AS "projectId"
            FROM card_charges c ORDER BY c.charge_date, c.created_at`),
    rows(`SELECT k.id, ${DAY('k.check_date')} AS date, k.check_number AS "checkNumber", k.payee, k.category, k.amount_cents::float8 AS "amountCents", k.project_id AS "projectId"
            FROM checks k WHERE k.voided_on IS NULL ORDER BY k.check_date, k.created_at`),
    rows(`SELECT c.id, ${DAY('c.cost_date')} AS date, c.description AS title, c.paid_by AS "paidBy", c.amount_cents::float8 AS "amountCents", c.project_id AS "projectId"
            FROM project_costs c ORDER BY c.cost_date`),
    rows(`SELECT b.qb_id AS id, ${DAY('b.txn_date')} AS date, b.kind, b.vendor, b.category, b.amount_cents::float8 AS "amountCents", b.project_id AS "projectId"
            FROM qb_costs b ORDER BY b.txn_date, b.qb_id`),
    rows(`SELECT y.id, ${DAY('y.paid_on')} AS date, y.amount_cents::float8 AS "amountCents", y.reference, y.method, y.release, c.project_id AS "projectId", c.id AS "subcontractId", s.name AS "subName"
            FROM subcontract_payments y JOIN subcontracts c ON c.id = y.subcontract_id JOIN subs s ON s.id = c.sub_id ORDER BY y.paid_on, y.created_at`),
  ]);
  const result = countOnce({ labor, cards, checks, costs, books, subs });
  const reviewed = new Set((await tx.query('SELECT pair_key FROM money_reviews')).rows.map((x) => x.pair_key));
  markDuplicates(result.rows, reviewed);
  return result;
}
