// src/services/ledger.js
// One list of all money that went out, each dollar counted once. Serves
// GET /api/reports/money-out in src/app.js for the "Money out" screen
// (moneyOutScreen in public/app.js).
// Read-only. Reads: labor_lines and card_charges (the spreadsheet's ledger
// tabs, 0042), checks (the register), project_costs (typed on a job) and
// qb_costs (the QuickBooks copy).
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
//     Pairs are made one to one, so two equal payments stay two.
//   * What is left of QuickBooks (bills, lines never written in the sheet) is
//     real spending too and is counted, marked as QuickBooks only.
//   * Flags, for the "To look at" list. They never change what is counted:
//       nojob       no job, and not an overhead bucket of the card ledger. When the
//                   sheet names a job Metivo does not have ("UPS9999"), the row
//                   carries that name as jobText so the screen can list them.
//       nocategory  nothing says what it was for
//       noreceipt   a card charge the sheet marks as having no receipt
//   * Amounts are whole US cents. A card credit is negative. Days are
//     calendar days ("2026-01-14"), no time zone.
//
// Security: money and pay. The route needs financials.view and row-level
// security checks it again; nothing here names another company.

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
export function countOnce({ labor, cards, checks, costs, books }) {
  const hasBooks = books.length > 0;
  const freeBooks = new Set(books);
  const take = (test) => { for (const b of freeBooks) if (test(b)) { freeBooks.delete(b); return b; } return null; };

  // Register checks against QuickBooks checks: same job, same amount, within 5 days.
  for (const k of checks) k.inBooks = Boolean(k.projectId && take((b) => b.kind === 'check' && b.projectId === k.projectId && b.amountCents === k.amountCents && b.date && daysApart(b.date, k.date) <= 5));

  // Labor: the ledger's lines are what is counted. From its first day on, labor checks in the
  // register and labor check/cash lines in QuickBooks are the payments of those lines.
  const laborStart = labor.reduce((min, l) => (min === null || l.date < min ? l.date : min), null);
  const paysLabor = (category, date) => laborStart !== null && /^labou?r\b/i.test(String(category ?? '').trim()) && Boolean(date) && date >= laborStart;
  const freeChecks = new Set(checks.filter((k) => !paysLabor(k.category, k.date)));
  for (const b of [...freeBooks]) if ((b.kind === 'check' || b.kind === 'cash') && paysLabor(b.category, b.date)) freeBooks.delete(b);

  // Card charges against QuickBooks card lines: same amount within 5 days, the same job first.
  for (const c of cards) {
    const near = (b) => b.kind === 'card' && b.amountCents === c.amountCents && b.date && daysApart(b.date, c.date) <= 5;
    c.inBooks = Boolean(take((b) => near(b) && b.projectId === c.projectId) ?? take(near));
  }

  const row = (source, r, more) => ({ source, id: r.id, date: r.date, projectId: r.projectId ?? null, amountCents: r.amountCents, category: tidyCategory(r.category), ...more, inBooks: hasBooks && !more.noBooksTag ? Boolean(more.inBooks) : null, flags: more.flags.filter(Boolean) });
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
      // A bucket written in the Project # cell ("Subscription", "Tools") is overhead on purpose; it also names the category when none is written.
      category: tidyCategory(c.category || (c.projectText && !/\d/.test(c.projectText) ? c.projectText : '')),
      flags: [!c.projectId && (!c.projectText || /\d/.test(c.projectText)) && 'nojob', !c.category && !(c.projectText && !/\d/.test(c.projectText)) && 'nocategory', !c.hasReceipt && c.amountCents > 0 && 'noreceipt'],
    })),
    // A labor check is already counted through the ledger's lines.
    ...checks.filter((k) => freeChecks.has(k)).map((k) => row('check', k, {
      title: k.payee,
      who: k.payee,
      detail: k.checkNumber ? `Check ${k.checkNumber}` : 'Check',
      inBooks: k.inBooks,
      flags: [!k.projectId && 'nojob', !k.category && 'nocategory'],
    })),
    ...costs.map((c) => row('cost', c, { title: c.title, who: c.paidBy || c.title, detail: c.paidBy ? `Paid by ${c.paidBy}` : 'Typed on the job', category: 'Job costs', inBooks: false, flags: [] })),
    ...[...freeBooks].map((b) => row('books', b, { title: b.vendor || b.category, who: b.vendor || b.category, detail: 'QuickBooks only', inBooks: true, flags: [!b.category && 'nocategory'] })),
  ];
  return { rows, books: hasBooks };
}

/** Every payment the caller may see, counted once. */
export async function moneyOut(tx) {
  const rows = async (sql) => (await tx.query(sql)).rows;
  const [labor, cards, checks, costs, books] = await Promise.all([
    rows(`SELECT l.id, ${DAY('l.work_date')} AS date, ${DAY('l.pay_date')} AS "payDate", l.person, l.rate_cents::float8 AS "rateCents", l.days::float8 AS days,
                 l.paid_cents::float8 AS "amountCents", l.project_id AS "projectId", l.category, l.location
            FROM labor_lines l ORDER BY l.work_date, l.created_at`),
    rows(`SELECT c.id, ${DAY('c.charge_date')} AS date, c.description, c.category, c.project_text AS "projectText", c.has_receipt AS "hasReceipt",
                 c.amount_cents::float8 AS "amountCents", c.project_id AS "projectId"
            FROM card_charges c ORDER BY c.charge_date, c.created_at`),
    rows(`SELECT k.id, ${DAY('k.check_date')} AS date, k.check_number AS "checkNumber", k.payee, k.category, k.amount_cents::float8 AS "amountCents", k.project_id AS "projectId"
            FROM checks k ORDER BY k.check_date, k.created_at`),
    rows(`SELECT c.id, ${DAY('c.cost_date')} AS date, c.description AS title, c.paid_by AS "paidBy", c.amount_cents::float8 AS "amountCents", c.project_id AS "projectId"
            FROM project_costs c ORDER BY c.cost_date`),
    rows(`SELECT b.qb_id AS id, ${DAY('b.txn_date')} AS date, b.kind, b.vendor, b.category, b.amount_cents::float8 AS "amountCents", b.project_id AS "projectId"
            FROM qb_costs b ORDER BY b.txn_date, b.qb_id`),
  ]);
  return countOnce({ labor, cards, checks, costs, books });
}
