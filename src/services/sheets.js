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

    const done = await sys(async (tx) => {
      const jobs = (await tx.query('SELECT id, name, job_number FROM projects WHERE company_id = $1', [companyId])).rows;
      // "UPS8166" -> the one job carrying 8166 in its name or job number.
      const jobFor = (text) => {
        const numbers = text.match(/\d{3,}/g) ?? [];
        if (numbers.length === 0) return null;
        const hits = jobs.filter((j) => { const own = `${j.name} ${j.job_number}`.match(/\d{3,}/g) ?? []; return numbers.every((n) => own.includes(n)); });
        return hits.length === 1 ? hits[0].id : null;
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
      for (const c of checks) {
        const key = sameKey(c);
        const existing = have.get(key)?.shift();
        if (existing) {
          duplicates += 1;
          // A check that came in before its job existed gets the job now. One a
          // person already assigned is never moved.
          const job = existing.projectId ? null : jobFor(c.project);
          if (job) {
            await tx.query('UPDATE checks SET project_id = $1 WHERE id = $2 AND company_id = $3 AND project_id IS NULL', [job, existing.id, companyId]);
            linked += 1;
          }
          continue;
        }
        await tx.query(
          `INSERT INTO checks (company_id, project_id, check_date, check_number, payee, amount_cents, category, description, invoice, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [companyId, jobFor(c.project), c.date, c.number, c.payee, c.cents, c.category, c.description, c.invoice, actorUserId],
        );
        added += 1;
      }
      await tx.query('UPDATE connections SET synced_at = now(), sync_error = NULL WHERE id = $1', [row.id]);
      if (added > 0) await recordAudit(tx, { companyId, actorUserId, action: 'checks.imported', target: `${added} from Google Sheets` });
      return { added, duplicates, skipped, linked };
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
