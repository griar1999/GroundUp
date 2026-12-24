// src/services/sheets.js
// Reads a company's check register from its own Google Sheet into Metivo's
// check register, for companies that keep writing checks in a spreadsheet.
// The sheet is the one named on Settings > Connections > Google Drive
// ("Check register spreadsheet"). Serves /api/sheets in src/app.js, runs once
// a day from src/worker.js; shown by sheetSync in public/app.js.
// Reads: connections, projects, checks, Google Sheets. Writes: checks,
// connections.synced_at / sync_error, audit_log.
//
// Business and security rules:
//   * Read-only: Metivo asks Google for permission to read spreadsheets and
//     never writes to the sheet.
//   * The columns are found by their headings, the way the register is
//     usually kept: Date (or Timestamp), Check #, Amount, Category, Payable
//     (payee), Description, Invoice #, Project. A row needs a date, a payee
//     and an amount; anything else is skipped and counted.
//   * Duplicates are caught, so a check typed in both places appears once:
//     a numbered check is the same check when the number and amount agree; a
//     row without a number when the day, payee and amount agree. If the sheet
//     holds the same thing three times, Metivo ends up with three, not more.
//   * The Project cell ("UPS8166") is tied to the one job whose name or job
//     number carries that number. No such job, or two: the check comes in
//     without a job and shows as unassigned on the Checks screen. When the
//     job is added later, the next read ties the check to it.
//   * Two more tabs of the same spreadsheet are read when they are there: the
//     card ledger (a tab named like "AMEX Ledger": Date, Description, an
//     unnamed category column, Project #, Matched, Amount) and the labor
//     ledger (Date, Pay Date, Name, Pay Rate, Days, Paid Amount, Location,
//     Category). They are copies, not a register people edit in Metivo: the
//     spreadsheet is the truth, so each read replaces the company's rows
//     with what the tab holds now (card_charges, labor_lines; 0042). A tab
//     that is missing or has other headings is left alone, and a problem
//     with these tabs never stops the checks from coming in.
//   * In the card ledger a payment made to the card ("ONLINE PAYMENT - THANK
//     YOU", Project # "Payment") is not spending and is left out. An amount
//     in brackets is a credit and is kept as a negative amount. Matched = N
//     means there is no receipt.
//   * Runs as the system (also without anyone signed in), so every query
//     names the company. Checks are money: only what the register already
//     shows to people with financials.view is created here.

import { HttpError } from '../errors.js';
import { withSystem } from '../db/tenant.js';
import { recordAudit } from './audit.js';

const MAX_ROWS = 5000;
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');

/** The spreadsheet id and tab (gid) inside a Google Sheets link, or null. */
export function sheetLink(link) {
  const m = String(link ?? '').match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{20,100})(?:[/?#]|$)/);
  if (!m) return null;
  const gid = String(link).match(/[#?&]gid=(\d{1,12})/);
  return { id: m[1], gid: gid ? Number(gid[1]) : null };
}

/** "12/15/2025" or "2025-12-15" as "2025-12-15"; anything else null. */
function dayOf(value) {
  const raw = clean(value);
  let m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) {
    const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:\s|$)/);
    if (us) m = [null, us[3].length === 2 ? `20${us[3]}` : us[3], us[1], us[2]];
  }
  if (!m) return null;
  const text = `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null;
}

/** "$2,600.00" as whole cents; a register only holds money paid out, so the sign is dropped. */
function centsOf(value) {
  const n = Number(clean(value).replace(/[$,()\s-]/g, ''));
  return clean(value) === '' || Number.isNaN(n) ? null : Math.round(n * 100);
}

/** "($50.00)" as -5000: in the card ledger an amount in brackets (or with a minus) is a credit. */
function signedCentsOf(value) {
  const cents = centsOf(value);
  return cents === null ? null : /^\s*[(-]/.test(String(value)) ? -cents : cents;
}

/** A plain number cell ("8.5"), or null. */
const numberOf = (value) => { const n = Number(clean(value).replace(/,/g, '')); return clean(value) === '' || Number.isNaN(n) || n < 0 || n > 100000 ? null : n; };

/** The heading row of a tab (within its first 20 rows) and a finder for its columns, or null when the tab is something else. */
function headings(rows, ...needed) {
  const top = rows.slice(0, 20).findIndex((r) => needed.every((p) => r.some((c) => p.test(clean(c)))));
  if (top < 0) return null;
  const heads = rows[top].map(clean);
  const find = (...patterns) => { for (const p of patterns) { const i = heads.findIndex((h) => p.test(h)); if (i >= 0) return i; } return -1; };
  return { top, heads, find, body: rows.slice(top + 1, top + 1 + MAX_ROWS).filter((r) => !r.every((c) => clean(c) === '')) };
}

/**
 * The card ledger's rows as charges; null when the tab is not a card ledger.
 * @returns {{ charges: object[], skipped: number } | null}
 */
export function readCards(rows) {
  const h = headings(rows, /^date/i, /description/i, /amount/i);
  if (!h || h.find(/payable|payee|check\s*(#|no)/i) >= 0) return null;
  const at = { date: h.find(/^date/i), description: h.find(/description/i), project: h.find(/project|job/i), matched: h.find(/match|receipt/i), amount: h.find(/amount/i) };
  // The category column carries no heading in the sheet: it is the one right after Description.
  const named = h.find(/category|type/i);
  at.category = named >= 0 ? named : h.heads[at.description + 1] === '' ? at.description + 1 : -1;
  const cell = (r, i, max) => (i >= 0 ? clean(r[i]).slice(0, max) : '');
  const charges = [];
  let skipped = 0;
  for (const r of h.body) {
    const charge = { date: dayOf(r[at.date]), description: cell(r, at.description, 200), category: cell(r, at.category, 80), project: cell(r, at.project, 60), cents: signedCentsOf(r[at.amount]), hasReceipt: /^y(es)?$/i.test(cell(r, at.matched, 20)) };
    // Paying the card is moving money, not spending it.
    if (/^payment$/i.test(charge.project) || /payment\s*-\s*thank you|^online payment|^autopay/i.test(charge.description)) continue;
    if (!charge.date || !charge.description || charge.cents === null || Math.abs(charge.cents) > 100_000_000_000) skipped += 1;
    else charges.push(charge);
  }
  return { charges, skipped };
}

/**
 * The labor ledger's rows as pay lines; null when the tab is not a labor ledger.
 * @returns {{ lines: object[], skipped: number } | null}
 */
export function readLabor(rows) {
  const h = headings(rows, /^date/i, /^name/i, /paid amount|^paid|^total/i);
  if (!h) return null;
  const at = { date: h.find(/^date/i), payDate: h.find(/pay\s*date/i), person: h.find(/^name/i), rate: h.find(/rate/i), days: h.find(/^days/i), total: h.find(/^total/i), paid: h.find(/paid amount/i, /^paid/i), hours: h.find(/hours/i), location: h.find(/location|project|job/i), category: h.find(/category/i) };
  const cell = (r, i, max) => (i >= 0 ? clean(r[i]).slice(0, max) : '');
  const lines = [];
  let skipped = 0;
  for (const r of h.body) {
    // What was paid; a line with only a total (not yet marked paid) counts at its total.
    const line = { date: dayOf(r[at.date]), payDate: at.payDate >= 0 ? dayOf(r[at.payDate]) : null, person: cell(r, at.person, 120), rateCents: at.rate >= 0 ? centsOf(r[at.rate]) : null, days: at.days >= 0 ? numberOf(r[at.days]) : null, hours: at.hours >= 0 ? numberOf(r[at.hours]) : null, cents: (at.paid >= 0 ? centsOf(r[at.paid]) : null) ?? (at.total >= 0 ? centsOf(r[at.total]) : null), location: cell(r, at.location, 60), category: cell(r, at.category, 80) };
    if (!line.date || !line.person || line.cents === null || line.cents > 100_000_000_000) skipped += 1;
    else lines.push(line);
  }
  return { lines, skipped };
}

/** What makes two register rows the same check (see the rules at the top). */
const sameKey = (c) => (c.number ? `n|${c.number.toLowerCase().replace(/^0+(?=\d)/, '')}|${c.cents}` : `d|${c.date}|${c.payee.toLowerCase()}|${c.cents}`);

/**
 * Turns the sheet's rows into checks.
 * @param rows the tab's cells as text, heading row included
 * @returns {{ checks: object[], skipped: number }}
 */
export function readRegister(rows) {
  const top = rows.slice(0, 20).findIndex((r) => r.some((c) => /amount/i.test(clean(c))) && r.some((c) => /payable|payee|paid to|pay to|vendor/i.test(clean(c))));
  if (top < 0) throw new HttpError(502, 'sheet_failed', 'That tab has no Amount and Payable columns to read.');
  const heads = rows[top].map(clean);
  const find = (...patterns) => { for (const p of patterns) { const i = heads.findIndex((h) => p.test(h)); if (i >= 0) return i; } return -1; };
  const at = {
    date: find(/^date/i, /timestamp/i, /date/i),
    number: find(/check\s*(#|no|num)/i, /^check/i, /^#$/),
    amount: find(/^amount/i, /amount/i),
    category: find(/category/i),
    payee: find(/payable|payee|paid to|pay to|vendor/i),
    description: find(/description|memo|notes?/i),
    invoice: find(/invoice/i),
    project: find(/project|job/i),
  };
  const cell = (r, i, max) => (i >= 0 ? clean(r[i]).slice(0, max) : '');
  const checks = [];
  let skipped = 0;
  for (const r of rows.slice(top + 1, top + 1 + MAX_ROWS)) {
    if (r.every((c) => clean(c) === '')) continue;
    const check = { date: dayOf(r[at.date]), number: cell(r, at.number, 20), cents: centsOf(r[at.amount]), category: cell(r, at.category, 80), payee: cell(r, at.payee, 120), description: cell(r, at.description, 200), invoice: cell(r, at.invoice, 60), project: cell(r, at.project, 60) };
    if (!check.date || !check.payee || check.cents === null || check.cents > 100_000_000_000) skipped += 1;
    else checks.push(check);
  }
  return { checks, skipped };
}

/**
 * Reads the company's sheet and adds the checks Metivo does not have yet.
 * @returns {{ added: number, duplicates: number, skipped: number, linked: number }}
 */
export async function importChecks({ db, connectors }, companyId, actorUserId = null) {
  const sys = (fn) => withSystem(db, fn);
  const app = connectors.app('gdrive');
  const row = (await sys((tx) => tx.query(`SELECT id, token_cipher, settings FROM connections WHERE company_id = $1 AND provider = 'gdrive' AND user_id IS NULL AND token_cipher IS NOT NULL`, [companyId]))).rows[0];
  if (!app || !row) throw new HttpError(409, 'google_not_connected', 'Google Drive is not connected.');
  const link = sheetLink(row.settings?.checkSheet);
  if (!link) throw new HttpError(409, 'sheet_not_set', 'Add the link to the check register spreadsheet first.');
  try {
    const tokens = await app.refresh(await connectors.open(row.token_cipher));
    const tabs = await app.tabs(tokens, link.id);
    // The tab the link points at; without one, a tab called "Checks", else the first.
    const tab = tabs.find((t) => t.gid === link.gid) ?? tabs.find((t) => /check/i.test(t.title)) ?? tabs[0];
    if (!tab) throw new HttpError(502, 'sheet_failed', 'That spreadsheet has no tab to read.');
    const { checks, skipped } = readRegister(await app.values(tokens, link.id, tab.title));
    // The two ledger tabs, found by name; a tab that cannot be read is simply not replaced this time.
    const ledgerTab = async (pattern, read) => {
      const found = tabs.find((t) => t !== tab && pattern.test(t.title));
      if (!found) return null;
      try { return read(await app.values(tokens, link.id, found.title)); } catch { return null; }
    };
    const cards = await ledgerTab(/amex|card|credit/i, readCards);
    const labor = await ledgerTab(/labor|labour/i, readLabor);

    const done = await sys(async (tx) => {
      const jobs = (await tx.query(`SELECT id, name, job_number, to_char(start_date, 'YYYY-MM-DD') AS start FROM projects WHERE company_id = $1`, [companyId])).rows;
      // "UPS8166" -> the one job carrying 8166 in its name or job number.
      // A store can have more than one job (owner, 2026-12-24: UPS 1450 finished in August 2026 and starts again in
      // January 2027). Then the row goes to the job whose start date is nearest its own date; with no date to go by,
      // or no start dates on those jobs, it stays unassigned rather than guessed.
      const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
      const jobFor = (text, date = null) => {
        const numbers = text.match(/\d{3,}/g) ?? [];
        if (numbers.length === 0) return null;
        const hits = jobs.filter((j) => { const own = `${j.name} ${j.job_number}`.match(/\d{3,}/g) ?? []; return numbers.every((n) => own.includes(n)); });
        if (hits.length === 1) return hits[0].id;
        const dated = date ? hits.filter((j) => j.start).sort((a, b) => days(a.start, date) - days(b.start, date)) : [];
        return dated.length > 0 && dated.length === hits.length && (dated.length === 1 || days(dated[0].start, date) < days(dated[1].start, date)) ? dated[0].id : null;
      };
      // The checks Metivo already holds, by what makes them the same check; the
      // sheet may add only what is beyond those. Each one answers for one sheet row.
      const have = new Map();
      for (const c of (await tx.query(`SELECT id, project_id AS "projectId", to_char(check_date, 'YYYY-MM-DD') AS date, check_number AS number, payee, amount_cents::float8 AS cents FROM checks WHERE company_id = $1 ORDER BY created_at`, [companyId])).rows) {
        if (!have.has(sameKey(c))) have.set(sameKey(c), []);
        have.get(sameKey(c)).push(c);
      }
      let added = 0;
      let duplicates = 0;
      let linked = 0;
      let renumbered = 0;
      // First every sheet row that is already held under its number; then the rest. A row left over that has the same
      // day, payee and amount as a held check nothing in the sheet claimed is that check with a new number (owner,
      // 2026-12-13: the sheet renumbered nine checks by 7 on Dec 10 and each was added a second time). Its number is
      // updated instead of adding the check again.
      const pending = [];
      for (const c of checks) {
        const existing = have.get(sameKey(c))?.shift();
        if (!existing) { pending.push(c); continue; }
        duplicates += 1;
        // A check that came in before its job existed gets the job now. One a
        // person already assigned is never moved.
        const job = existing.projectId ? null : jobFor(c.project, c.date);
        if (job) {
          await tx.query('UPDATE checks SET project_id = $1 WHERE id = $2 AND company_id = $3 AND project_id IS NULL', [job, existing.id, companyId]);
          linked += 1;
        }
      }
      const loose = (c) => `${c.date}|${String(c.payee ?? '').trim().toLowerCase()}|${c.cents}`;
      const unclaimed = new Map();
      for (const list of have.values()) for (const c of list) { const k = loose(c); if (!unclaimed.has(k)) unclaimed.set(k, []); unclaimed.get(k).push(c); }
      for (const c of pending) {
        const existing = c.number ? unclaimed.get(loose(c))?.shift() : null;
        if (existing) {
          await tx.query('UPDATE checks SET check_number = $1 WHERE id = $2 AND company_id = $3', [c.number, existing.id, companyId]);
          renumbered += 1;
          continue;
        }
        await tx.query(
          `INSERT INTO checks (company_id, project_id, check_date, check_number, payee, amount_cents, category, description, invoice, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [companyId, jobFor(c.project, c.date), c.date, c.number, c.payee, c.cents, c.category, c.description, c.invoice, actorUserId],
        );
        added += 1;
      }
      // The ledger tabs are copies of the sheet: what is there now replaces what was read before.
      if (cards) {
        await tx.query('DELETE FROM card_charges WHERE company_id = $1', [companyId]);
        for (const c of cards.charges) await tx.query(`INSERT INTO card_charges (company_id, project_id, charge_date, description, category, project_text, has_receipt, amount_cents) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [companyId, jobFor(c.project, c.date), c.date, c.description, c.category, c.project, c.hasReceipt, c.cents]);
      }
      if (labor) {
        await tx.query('DELETE FROM labor_lines WHERE company_id = $1', [companyId]);
        for (const l of labor.lines) await tx.query(`INSERT INTO labor_lines (company_id, project_id, work_date, pay_date, person, rate_cents, days, hours, paid_cents, location, category) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [companyId, jobFor(l.location, l.date), l.date, l.payDate, l.person, l.rateCents, l.days, l.hours, l.cents, l.location, l.category]);
      }
      await tx.query('UPDATE connections SET synced_at = now(), sync_error = NULL WHERE id = $1', [row.id]);
      if (added > 0) await recordAudit(tx, { companyId, actorUserId, action: 'checks.imported', target: `${added} from Google Sheets` });
      return { added, duplicates, renumbered, skipped, linked, cardCharges: cards?.charges.length ?? null, laborLines: labor?.lines.length ?? null };
    });
    return done;
  } catch (err) {
    const message = err instanceof HttpError ? err.message : 'The spreadsheet could not be read. Try again.';
    await sys((tx) => tx.query('UPDATE connections SET sync_error = $1 WHERE id = $2', [message.slice(0, 300), row.id]));
    throw err instanceof HttpError ? err : new HttpError(502, 'sheet_failed', message);
  }
}

/** Every company with Google connected and a sheet named; one failing does not stop the rest. @returns checks added */
export async function importAll(deps) {
  if (!deps.connectors.app('gdrive')) return 0;
  const { rows } = await withSystem(deps.db, (tx) => tx.query(`SELECT company_id FROM connections WHERE provider = 'gdrive' AND user_id IS NULL AND token_cipher IS NOT NULL AND COALESCE(settings->>'checkSheet', '') <> ''`));
  let added = 0;
  for (const r of rows) added += (await importChecks(deps, r.company_id).catch(() => ({ added: 0 }))).added;
  return added;
}

/** For the Google Drive connection screen: when the sheet was last read and the last problem. */
export async function status(tx) {
  const c = (await tx.query(`SELECT synced_at AS "syncedAt", sync_error AS "syncError", COALESCE(settings->>'checkSheet', '') <> '' AS "hasSheet" FROM connections WHERE provider = 'gdrive' AND user_id IS NULL`)).rows[0];
  return { syncedAt: c?.syncedAt ?? null, syncError: c?.syncError ?? null, hasSheet: c?.hasSheet ?? false };
}
