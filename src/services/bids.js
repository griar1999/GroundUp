// src/services/bids.js
// Subcontractor bids on a job: bid packages (one per trade: a scope list, drawings, due date), invites to subs on a
// private link, the bids they send back (or the company types in), the side-by-side comparison with the
// recommended award, the award itself (subcontracts, and a line on the job's estimate), and subcontract change
// orders. Serves a job's Bids tab and the sub's bid page (public/app.js) through /api/projects/:id/bid-packages,
// /api/bid-packages/*, /api/bid-invites/*, /api/subcontracts/* and /api/public/bid/:token* (src/app.js); reads and
// writes bid_packages, bid_invites, subcontracts and subcontract_changes (db/migrations/0055_subcontractor_bids.sql),
// reads subs (src/services/subs.js for the history) and job files (src/services/files.js), and adds estimate lines
// (src/services/estimates.js).
//
// How bids are compared (the owner's rules, 2026-12-09):
//   * Each bid is priced per scope item. Where a sub left an item out or excluded it, it is "plugged" with the
//     lowest price another sub gave for that item, so every bid covers the same scope (leveled total).
//   * Expected cost = leveled total x (1 + the sub's change-order rate): a sub's past change orders count toward
//     the recommendation, not just shown (src/services/subs.js, DEFAULT_CO_RATE for a sub with no history).
//   * The recommendation is the lowest expected cost among subs whose insurance has not run out; items that sub
//     excluded go to the lowest bidder for each.
//   * Money is whole cents; days are Pacific time.
//
// Security: money rights only (financials.view / financials.edit); the routes check and row-level security checks
// again. A sub has no login: their side runs as the system, limited here to the one invite their link names, and
// only a scrambled copy of the link's secret is stored.

import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { randomToken, sha256Hex } from '../auth/sessions.js';
import { recordAudit, firstInWhile } from './audit.js';
import { coRate, DEFAULT_CO_RATE } from './subs.js';
import { addLine } from './estimates.js';

export const LINK_DAYS = 60;
const MAX_CENTS = 100_000_000_000;
const MAX_QUOTE_BASE64 = 6_700_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (message) => new HttpError(400, 'invalid_bid', message);
const notFound = () => new HttpError(404, 'bid_not_found');
const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const longText = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const pacificDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

function when(value, what) {
  if (value === null || value === undefined || value === '') return null;
  const t = new Date(value);
  if (typeof value !== 'string' || Number.isNaN(t.getTime())) throw invalid(`Enter a valid ${what}.`);
  return t.toISOString();
}

function weeks(value) {
  if (value === null || value === undefined || value === '') return null;
  if (!Number.isInteger(value) || value < 1 || value > 520) throw invalid('Enter the schedule in whole weeks.');
  return value;
}

// --- Packages ----------------------------------------------------------------------------------------------------

function readPackage(input) {
  const trade = text(input?.trade, 60);
  if (!trade) throw invalid('Enter the trade.');
  const names = (Array.isArray(input?.scope) ? input.scope : []).map((s) => text(typeof s === 'string' ? s : s?.name, 200)).filter(Boolean);
  if (names.length < 1 || names.length > 60) throw invalid('List 1 to 60 scope items.');
  // Keys stay with their item when the list is edited, so prices already sent keep their meaning.
  const old = new Map((Array.isArray(input?.scope) ? input.scope : []).filter((s) => s?.key && s?.name).map((s) => [text(s.name, 200), String(s.key).slice(0, 12)]));
  const used = new Set();
  const scope = names.map((name, i) => {
    let key = old.get(name) ?? `k${i + 1}`;
    while (used.has(key)) key = `k${Math.floor(Math.random() * 1e6)}`;
    used.add(key);
    return { key, name };
  });
  const fileIds = [...new Set(Array.isArray(input?.fileIds) ? input.fileIds : [])];
  if (fileIds.length > 40 || fileIds.some((id) => typeof id !== 'string' || !UUID.test(id))) throw invalid('Choose the files again.');
  return { trade, scope, dueAt: when(input?.dueAt, 'due date'), walkthroughAt: when(input?.walkthroughAt, 'walkthrough time'), scheduleWeeks: weeks(input?.scheduleWeeks), notes: longText(input?.notes, 2000), fileIds };
}

async function needPackage(tx, id) {
  const p = (await tx.query(
    `SELECT b.id, b.project_id AS "projectId", b.trade, b.scope, b.due_at AS "dueAt", b.walkthrough_at AS "walkthroughAt", b.schedule_weeks AS "scheduleWeeks",
            b.notes, b.file_ids AS "fileIds", b.status, p.name AS "jobName"
       FROM bid_packages b JOIN projects p ON p.id = b.project_id WHERE b.id = $1`,
    [id],
  )).rows[0];
  if (!p) throw new HttpError(404, 'bid_package_not_found');
  return p;
}

// Only files of this job may be offered to subs.
async function checkFiles(tx, projectId, fileIds) {
  if (fileIds.length === 0) return;
  const found = (await tx.query('SELECT count(*)::int AS n FROM files WHERE project_id = $1 AND id = ANY($2::uuid[])', [projectId, fileIds])).rows[0].n;
  if (found !== fileIds.length) throw invalid('One of those files is not on this job.');
}

const INVITE_COLUMNS = `i.id, i.sub_id AS "subId", s.name AS "subName", s.email, s.phone, s.preferred, to_char(s.coi_expires, 'YYYY-MM-DD') AS "coiExpires",
  i.sent_at AS "sentAt", i.viewed_at AS "viewedAt", i.reminded_at AS "remindedAt", i.submitted_at AS "submittedAt", i.prices, i.total_cents::float8 AS "totalCents",
  i.exclusions, i.notes, i.schedule_weeks AS "scheduleWeeks", i.source, i.quote_file_name AS "quoteFileName", i.quote_base64 IS NOT NULL AS "hasQuote", i.declined`;

/** The job's packages, each with its invites and, once awarded, its subcontracts. */
export async function listPackages(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  const packages = (await tx.query(
    `SELECT id, trade, scope, due_at AS "dueAt", walkthrough_at AS "walkthroughAt", schedule_weeks AS "scheduleWeeks", notes, file_ids AS "fileIds", status
       FROM bid_packages WHERE project_id = $1 ORDER BY created_at`,
    [projectId],
  )).rows;
  for (const p of packages) {
    p.invites = (await tx.query(`SELECT ${INVITE_COLUMNS} FROM bid_invites i JOIN subs s ON s.id = i.sub_id WHERE i.package_id = $1 ORDER BY lower(s.name)`, [p.id])).rows;
    p.subcontracts = (await tx.query(
      `SELECT c.id, c.sub_id AS "subId", s.name AS "subName", c.item_keys AS "itemKeys", c.amount_cents::float8 AS "amountCents", c.document_id AS "documentId",
              d.status AS "documentStatus",
              (SELECT COALESCE(sum(x.amount_cents), 0)::float8 FROM subcontract_changes x WHERE x.subcontract_id = c.id) AS "changeCents"
         FROM subcontracts c JOIN subs s ON s.id = c.sub_id LEFT JOIN documents d ON d.id = c.document_id WHERE c.package_id = $1 ORDER BY c.created_at, c.amount_cents DESC`,
      [p.id],
    )).rows;
  }
  return packages;
}

export async function createPackage(tx, ctx, projectId, input) {
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  const p = readPackage(input);
  await checkFiles(tx, projectId, p.fileIds);
  const id = (await tx.query(
    `INSERT INTO bid_packages (company_id, project_id, trade, scope, due_at, walkthrough_at, schedule_weeks, notes, file_ids, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [ctx.companyId, projectId, p.trade, JSON.stringify(p.scope), p.dueAt, p.walkthroughAt, p.scheduleWeeks, p.notes, p.fileIds, ctx.userId],
  )).rows[0].id;
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'bid_package.created', target: `${job.name}: ${p.trade}` });
  return { id };
}

/** Changes an open package. Prices already sent keep their items (matched by name). */
export async function updatePackage(tx, ctx, id, input) {
  const cur = await needPackage(tx, id);
  if (cur.status !== 'open') throw new HttpError(409, 'bid_package_awarded', 'This trade is already awarded.');
  const p = readPackage({ ...input, scope: (Array.isArray(input?.scope) ? input.scope : []).map((s) => (typeof s === 'string' ? { name: s, key: cur.scope.find((c) => c.name === text(s, 200))?.key } : s)) });
  await checkFiles(tx, cur.projectId, p.fileIds);
  await tx.query(
    'UPDATE bid_packages SET trade = $1, scope = $2, due_at = $3, walkthrough_at = $4, schedule_weeks = $5, notes = $6, file_ids = $7 WHERE id = $8',
    [p.trade, JSON.stringify(p.scope), p.dueAt, p.walkthroughAt, p.scheduleWeeks, p.notes, p.fileIds, id],
  );
}

/** Removes a package that was not awarded (its invites' links stop working). */
export async function deletePackage(tx, ctx, id) {
  const cur = await needPackage(tx, id);
  if (cur.status !== 'open') throw new HttpError(409, 'bid_package_awarded', 'An awarded trade cannot be removed.');
  await tx.query('DELETE FROM bid_packages WHERE id = $1', [id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'bid_package.deleted', target: `${cur.jobName}: ${cur.trade}` });
}

// --- Invites ----------------------------------------------------------------------------------------------------

/**
 * Invites subs to bid. A sub already invited gets a fresh link (the old one stops working); their bid stays.
 * @returns for each sub, what the route needs to e-mail or text the link: { inviteId, subName, email, phone, token }
 */
export async function invite(tx, ctx, packageId, input) {
  const p = await needPackage(tx, packageId);
  if (p.status !== 'open') throw new HttpError(409, 'bid_package_awarded', 'This trade is already awarded.');
  const subIds = [...new Set(Array.isArray(input?.subIds) ? input.subIds : [])];
  if (subIds.length < 1 || subIds.length > 30 || subIds.some((id) => typeof id !== 'string' || !UUID.test(id))) throw invalid('Choose 1 to 30 subcontractors.');
  const subs = (await tx.query('SELECT id, name, email, phone FROM subs WHERE id = ANY($1::uuid[]) AND NOT archived', [subIds])).rows;
  if (subs.length !== subIds.length) throw invalid('One of those subcontractors no longer exists.');
  const out = [];
  for (const s of subs) {
    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    const id = (await tx.query(
      `INSERT INTO bid_invites (company_id, package_id, sub_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))
       ON CONFLICT (package_id, sub_id) DO UPDATE SET token_hash = $4, expires_at = now() + make_interval(days => $5), sent_at = now(), declined = false
       RETURNING id`,
      [ctx.companyId, packageId, s.id, tokenHash, LINK_DAYS],
    )).rows[0].id;
    out.push({ inviteId: id, subName: s.name, email: s.email, phone: s.phone, token });
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'bid.invited', target: `${p.jobName}: ${p.trade} (${subs.length})`, detail: { emails: subs.length } });
  return { trade: p.trade, jobName: p.jobName, dueAt: p.dueAt, invites: out };
}

/** Reads a bid: prices per scope item (a number of cents, or null for excluded), exclusions, notes, schedule. */
function readBid(scope, input) {
  const keys = new Set(scope.map((s) => s.key));
  const raw = input?.prices;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('Enter your price for each item.');
  const prices = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!keys.has(key)) throw invalid('Your bid lists an item that is not in the scope. Open the page again.');
    if (value === null) prices[key] = null;
    else if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_CENTS) prices[key] = value;
    else throw invalid('Enter each price as an amount, for example 42000.');
  }
  if (!Object.values(prices).some((v) => v !== null)) throw invalid('Enter a price for at least one item.');
  const total = Object.values(prices).reduce((sum, v) => sum + (v ?? 0), 0);
  if (total > MAX_CENTS) throw invalid('That bid is too large.');
  let quote = null;
  if (input?.quoteBase64 != null && input.quoteBase64 !== '') {
    const data = input.quoteBase64;
    if (typeof data !== 'string' || data.length > MAX_QUOTE_BASE64 || !BASE64.test(data)) throw invalid('The quote PDF must be 5 MB or smaller.');
    if (atob(data.slice(0, 8)).slice(0, 5) !== '%PDF-') throw invalid('Only a PDF quote can be attached.');
    quote = { data, name: text(input.quoteFileName, 200) || 'quote.pdf' };
  }
  return { prices, total, exclusions: longText(input?.exclusions, 2000), notes: longText(input?.notes, 2000), scheduleWeeks: weeks(input?.scheduleWeeks), quote };
}

async function saveBid(tx, inviteId, scope, input, source) {
  const b = readBid(scope, input);
  await tx.query(
    `UPDATE bid_invites SET prices = $2, total_cents = $3, exclusions = $4, notes = $5, schedule_weeks = $6, source = $7, submitted_at = now(), declined = false,
            quote_file_name = CASE WHEN $8::text IS NULL THEN quote_file_name ELSE $9 END, quote_base64 = COALESCE($8, quote_base64)
      WHERE id = $1`,
    [inviteId, JSON.stringify(b.prices), b.total, b.exclusions, b.notes, b.scheduleWeeks, source, b.quote?.data ?? null, b.quote?.name ?? ''],
  );
  return b;
}

/** The company types in a bid a sub sent another way (a call, an e-mail, a PDF read by the reader: source 'pdf'). */
export async function typeBid(tx, ctx, inviteId, input) {
  const i = (await tx.query('SELECT package_id FROM bid_invites WHERE id = $1', [inviteId])).rows[0];
  if (!i) throw notFound();
  const p = await needPackage(tx, i.package_id);
  if (p.status !== 'open') throw new HttpError(409, 'bid_package_awarded', 'This trade is already awarded.');
  await saveBid(tx, inviteId, p.scope, input, input?.source === 'pdf' ? 'pdf' : 'typed');
}

/** A PDF quote attached to a bid, for a signed-in person with money rights. */
export async function quoteFile(tx, inviteId) {
  const row = (await tx.query('SELECT quote_file_name, quote_base64 FROM bid_invites WHERE id = $1', [inviteId])).rows[0];
  if (!row?.quote_base64) throw notFound();
  return { fileName: row.quote_file_name || 'quote.pdf', mime: 'application/pdf', bytes: Uint8Array.from(atob(row.quote_base64), (c) => c.charCodeAt(0)) };
}

// --- The sub's page (no login; found by the link's secret) ----------------------------------------------------------

async function byToken(tx, token, { forUpdate = false } = {}) {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw notFound();
  const row = (await tx.query(
    `SELECT i.*, b.scope, b.trade, b.due_at, b.walkthrough_at, b.schedule_weeks AS package_weeks, b.notes AS package_notes, b.file_ids, b.status AS package_status,
            b.project_id, b.id AS pkg_id, p.name AS job_name, c.name AS company_name, s.name AS sub_name,
            (SELECT u.email FROM users u WHERE u.id = b.created_by) AS creator_email
       FROM bid_invites i JOIN bid_packages b ON b.id = i.package_id JOIN projects p ON p.id = b.project_id
       JOIN companies c ON c.id = i.company_id JOIN subs s ON s.id = i.sub_id
      WHERE i.token_hash = $1 AND i.expires_at > now()
        -- An archived sub, or an archived job, closes the link (security review, 2026-12-10).
        AND NOT s.archived AND p.archived_at IS NULL${forUpdate ? ' FOR UPDATE OF i' : ''}`,
    [await sha256Hex(token)],
  )).rows[0];
  if (!row) throw notFound();
  return row;
}

/** What the sub's page shows: the job, the trade, the scope to price, the drawings, and their bid so far. */
export async function publicView(db, token) {
  return withSystem(db, async (tx) => {
    const i = await byToken(tx, token);
    if (!i.viewed_at) await tx.query('UPDATE bid_invites SET viewed_at = now() WHERE id = $1', [i.id]);
    const files = i.file_ids.length ? (await tx.query('SELECT id, file_name AS "fileName" FROM files WHERE id = ANY($1::uuid[]) AND project_id = $2 ORDER BY file_name', [i.file_ids, i.project_id])).rows : [];
    return {
      companyName: i.company_name, jobName: i.job_name, subName: i.sub_name, trade: i.trade, scope: i.scope,
      dueAt: i.due_at, walkthroughAt: i.walkthrough_at, scheduleWeeks: i.package_weeks, notes: i.package_notes, files,
      open: i.package_status === 'open',
      bid: i.submitted_at ? { prices: i.prices, totalCents: Number(i.total_cents), exclusions: i.exclusions, notes: i.notes, scheduleWeeks: i.schedule_weeks, submittedAt: i.submitted_at, quoteFileName: i.quote_file_name } : null,
    };
  });
}

/** One of the drawings the package offers, for the sub. Nothing else of the job can be reached this way. */
export async function publicFile(db, token, fileId, store) {
  if (typeof fileId !== 'string' || !UUID.test(fileId)) throw notFound();
  return withSystem(db, async (tx) => {
    const i = await byToken(tx, token);
    if (!i.file_ids.includes(fileId)) throw notFound();
    const row = (await tx.query('SELECT file_name, mime, storage_key FROM files WHERE id = $1 AND project_id = $2', [fileId, i.project_id])).rows[0];
    const bytes = row && await store.get(row.storage_key);
    if (!bytes) throw notFound();
    return { fileName: row.file_name, mime: row.mime, bytes };
  });
}

/**
 * The sub sends (or changes) their bid, until the trade is awarded. A bid after the due date is still taken and
 * shows as late on the comparison. @returns what the route needs to tell the company.
 */
export async function publicSubmit(db, token, input) {
  return withSystem(db, async (tx) => {
    const i = await byToken(tx, token, { forUpdate: true });
    if (i.package_status !== 'open') throw new HttpError(409, 'bid_package_awarded', 'This trade has already been awarded. Thank you for bidding.');
    const b = await saveBid(tx, i.id, i.scope, input, 'page');
    const target = `${i.job_name}: ${i.trade} · ${i.sub_name}`;
    // One e-mail per sub's bid in 15 minutes, however often they re-send it (audit.firstInWhile).
    const fresh = await firstInWhile(tx, { companyId: i.company_id, action: 'bid.submitted', target });
    await recordAudit(tx, { companyId: i.company_id, actorUserId: null, action: 'bid.submitted', target });
    // creatorEmail: who to tell; kept from the sub's page (the route only e-mails it).
    return { companyId: i.company_id, projectId: i.project_id, packageId: i.pkg_id, jobName: i.job_name, trade: i.trade, subName: i.sub_name, totalCents: b.total, creatorEmail: fresh ? i.creator_email : null };
  });
}

/** The sub says they will not bid. */
export async function publicDecline(db, token) {
  return withSystem(db, async (tx) => {
    const i = await byToken(tx, token, { forUpdate: true });
    if (i.submitted_at) throw new HttpError(409, 'bid_sent', 'Your bid is already in.');
    await tx.query('UPDATE bid_invites SET declined = true WHERE id = $1', [i.id]);
  });
}

// --- Comparison and award -----------------------------------------------------------------------------------------

/**
 * The bids side by side: each bid's price per item, the low per item, plugs where a bid left an item out, the
 * leveled and expected totals, flags (late, longer schedule, insurance run out), and the recommendation.
 */
export async function level(tx, packageId) {
  const p = await needPackage(tx, packageId);
  const today = pacificDay();
  const invites = (await tx.query(`SELECT ${INVITE_COLUMNS} FROM bid_invites i JOIN subs s ON s.id = i.sub_id WHERE i.package_id = $1 ORDER BY lower(s.name)`, [packageId])).rows;
  const history = new Map((await tx.query(
    `SELECT s.id, (SELECT COALESCE(sum(c.amount_cents), 0)::float8 FROM subcontracts c WHERE c.sub_id = s.id) AS "subcontractCents",
            (SELECT COALESCE(sum(x.amount_cents), 0)::float8 FROM subcontract_changes x JOIN subcontracts c ON c.id = x.subcontract_id WHERE c.sub_id = s.id) AS "changeCents",
            (SELECT count(*)::int FROM bid_invites i WHERE i.sub_id = s.id AND i.submitted_at IS NOT NULL) AS "bidsIn",
            (SELECT count(DISTINCT c.package_id)::int FROM subcontracts c WHERE c.sub_id = s.id) AS "bidsWon"
       FROM subs s WHERE s.id = ANY($1::uuid[])`,
    [invites.map((i) => i.subId)],
  )).rows.map((h) => [h.id, h]));
  const bids = invites.filter((i) => i.submittedAt && i.prices);
  // Plugs and split awards come from subs whose insurance has not run out (all subs only when none has it): an
  // uninsured sub's price is shown, but never fills another bid's gap.
  const insured = (b) => !b.coiExpires || b.coiExpires >= today;
  const pool = bids.some(insured) ? bids.filter(insured) : bids;
  const priceOf = (bid, key) => (Object.hasOwn(bid.prices, key) ? bid.prices[key] : undefined);
  const items = p.scope.map((s) => {
    const values = bids.map((b) => priceOf(b, s.key)).filter((v) => Number.isFinite(v));
    return { ...s, lowCents: values.length ? Math.min(...values) : null };
  });
  const bidders = bids.map((b) => {
    const h = history.get(b.subId);
    const rate = coRate(h);
    const cells = {};
    let raw = 0;
    let leveled = 0;
    const plugged = [];
    for (const it of items) {
      const v = priceOf(b, it.key);
      if (Number.isFinite(v)) { cells[it.key] = { cents: v, low: v === it.lowCents }; raw += v; leveled += v; continue; }
      // Left out or excluded: the lowest price another sub gave for it.
      const others = pool.filter((o) => o !== b).map((o) => priceOf(o, it.key)).filter((x) => Number.isFinite(x));
      const plug = others.length ? Math.min(...others) : null;
      cells[it.key] = { cents: null, excluded: v === null, plugCents: plug };
      if (plug !== null) { leveled += plug; plugged.push(it.key); }
    }
    return {
      inviteId: b.id, subId: b.subId, name: b.subName, preferred: b.preferred, source: b.source, hasQuote: b.hasQuote,
      submittedAt: b.submittedAt, late: Boolean(p.dueAt && new Date(b.submittedAt) > new Date(p.dueAt)),
      scheduleWeeks: b.scheduleWeeks, slow: Boolean(p.scheduleWeeks && b.scheduleWeeks && b.scheduleWeeks > p.scheduleWeeks),
      coiExpires: b.coiExpires, coiOk: !b.coiExpires || b.coiExpires >= today,
      coRate: rate, coHistory: h.subcontractCents > 0, bidsIn: h.bidsIn, bidsWon: h.bidsWon,
      exclusions: b.exclusions, notes: b.notes,
      cells, rawCents: raw, leveledCents: leveled, plugged, expectedCents: Math.round(leveled * (1 + rate)),
    };
  });
  const eligible = bidders.filter((b) => b.coiOk);
  const best = eligible.length ? eligible.reduce((a, b) => (b.expectedCents < a.expectedCents ? b : a)) : null;
  const splits = best ? items.filter((it) => !Number.isFinite(best.cells[it.key].cents)).map((it) => {
    const low = eligible.filter((o) => o !== best && Number.isFinite(o.cells[it.key].cents)).sort((x, y) => x.cells[it.key].cents - y.cells[it.key].cents)[0];
    return low ? { key: it.key, inviteId: low.inviteId, name: low.name, cents: low.cells[it.key].cents } : { key: it.key, inviteId: null };
  }) : [];
  return {
    package: { id: p.id, trade: p.trade, jobName: p.jobName, dueAt: p.dueAt, scheduleWeeks: p.scheduleWeeks, status: p.status },
    items,
    bidders,
    defaultCoRate: DEFAULT_CO_RATE,
    recommendation: best ? { inviteId: best.inviteId, name: best.name, rawCents: best.rawCents, expectedCents: best.expectedCents, splits } : null,
    notIn: invites.filter((i) => !i.submittedAt).map((i) => ({ inviteId: i.id, name: i.subName, viewed: Boolean(i.viewedAt), declined: i.declined, remindedAt: i.remindedAt })),
  };
}

/**
 * Awards the trade: to one sub for the items they priced, and (split = true, the default) each item they left out
 * to the lowest bidder for it. Records a subcontract per sub, adds each to the job's estimate as a sub-bid line
 * when the job has an estimate, and closes the package. @returns the subcontracts made
 */
export async function award(tx, ctx, packageId, input) {
  const lv = await level(tx, packageId);
  if (lv.package.status !== 'open') throw new HttpError(409, 'bid_package_awarded', 'This trade is already awarded.');
  const winner = lv.bidders.find((b) => b.inviteId === input?.inviteId);
  if (!winner) throw invalid('Choose a bid that is in.');
  const take = new Map();
  const add = (bidder, key) => { if (!take.has(bidder)) take.set(bidder, []); take.get(bidder).push(key); };
  for (const it of lv.items) {
    if (Number.isFinite(winner.cells[it.key].cents)) add(winner, it.key);
    else if (input?.split !== false) {
      const low = lv.bidders.filter((o) => o !== winner && o.coiOk && Number.isFinite(o.cells[it.key].cents)).sort((x, y) => x.cells[it.key].cents - y.cells[it.key].cents)[0];
      if (low) add(low, it.key);
    }
  }
  const p = await needPackage(tx, packageId);
  const hasEstimate = (await tx.query('SELECT 1 FROM estimates WHERE project_id = $1', [p.projectId])).rows.length > 0;
  const made = [];
  for (const [bidder, keys] of take) {
    const amount = keys.reduce((sum, k) => sum + bidder.cells[k].cents, 0);
    const id = (await tx.query(
      'INSERT INTO subcontracts (company_id, project_id, package_id, sub_id, item_keys, amount_cents, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [ctx.companyId, p.projectId, packageId, bidder.subId, keys, amount, ctx.userId],
    )).rows[0].id;
    if (hasEstimate) await addLine(tx, ctx, p.projectId, { category: p.trade, item: `${p.trade}: ${bidder.name}`.slice(0, 200), bidCents: amount, source: 'sub', comment: keys.length < lv.items.length ? lv.items.filter((it) => keys.includes(it.key)).map((it) => it.name).join(', ').slice(0, 300) : '' });
    made.push({ id, subId: bidder.subId, subName: bidder.name, amountCents: amount, itemKeys: keys });
  }
  await tx.query("UPDATE bid_packages SET status = 'awarded' WHERE id = $1", [packageId]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'bid.awarded', target: `${p.jobName}: ${p.trade} · ${made.map((m) => m.subName).join(', ')}` });
  return { projectId: p.projectId, subcontracts: made };
}

// --- Subcontracts ------------------------------------------------------------------------------------------------

async function needSubcontract(tx, id) {
  const c = (await tx.query(
    `SELECT c.id, c.project_id AS "projectId", c.item_keys AS "itemKeys", c.amount_cents::float8 AS "amountCents", c.document_id AS "documentId",
            s.name AS "subName", s.contact_name AS "contactName", s.email, COALESCE(NULLIF(c.trade, ''), b.trade, 'Subcontract') AS trade,
            COALESCE(b.scope, '[]'::jsonb) AS scope, c.scope_text AS "scopeText", c.package_id AS "packageId", b.schedule_weeks AS "scheduleWeeks", p.name AS "jobName",
            i.exclusions
       FROM subcontracts c JOIN subs s ON s.id = c.sub_id LEFT JOIN bid_packages b ON b.id = c.package_id JOIN projects p ON p.id = c.project_id
       LEFT JOIN bid_invites i ON i.package_id = c.package_id AND i.sub_id = c.sub_id
      WHERE c.id = $1`,
    [id],
  )).rows[0];
  if (!c) throw new HttpError(404, 'subcontract_not_found');
  return c;
}

/**
 * The subcontract's wording: the parties, the job, the scope items with their prices, the sub's own exclusions
 * and the total. Shown as the printable page (the PDF) and sent on the signing link.
 */
export async function subcontractWording(tx, id) {
  const c = await needSubcontract(tx, id);
  const company = (await tx.query('SELECT name FROM companies WHERE id = (SELECT company_id FROM subcontracts WHERE id = $1)', [id])).rows[0];
  const bid = (await tx.query('SELECT prices FROM bid_invites WHERE package_id = (SELECT package_id FROM subcontracts WHERE id = $1) AND sub_id = (SELECT sub_id FROM subcontracts WHERE id = $1)', [id])).rows[0];
  const money = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  // An awarded subcontract lists the scope items it won with their bid prices; one added without a bid
  // (src/services/subpay.js) lists the scope as typed, one line per item.
  const items = c.packageId
    ? c.scope.filter((s) => c.itemKeys.includes(s.key)).map((s) => `- ${s.name}: ${money(bid?.prices?.[s.key] ?? 0)}`)
    : String(c.scopeText ?? '').split(/\n+/).map((line) => line.trim()).filter(Boolean).map((line) => `- ${line.replace(/^[-*]\s*/, '')}`);
  const body = [
    `Subcontract between ${company.name} (contractor) and ${c.subName} (subcontractor) for ${c.trade} work on ${c.jobName}.`,
    '', 'SCOPE OF WORK', ...items,
    ...(c.exclusions ? ['', 'SUBCONTRACTOR EXCLUSIONS', c.exclusions] : []),
    ...(c.scheduleWeeks ? ['', `SCHEDULE: complete within ${c.scheduleWeeks} weeks of notice to proceed.`] : []),
    '', `SUBCONTRACT AMOUNT ${money(c.amountCents)}`,
    '', 'Changes to this scope or amount are made only by a written change order signed by both parties.',
  ].join('\n').slice(0, 8000);
  return { title: `Subcontract · ${c.trade} · ${c.jobName}`.slice(0, 120), body, amountCents: c.amountCents, recipientName: c.contactName || c.subName, recipientEmail: c.email, projectId: c.projectId };
}

/** Links the signing copy (a documents row of kind 'subcontract') to the subcontract. */
export async function setDocument(tx, id, documentId) {
  await tx.query('UPDATE subcontracts SET document_id = $2 WHERE id = $1', [id, documentId]);
}

/** A change order on a subcontract: it counts toward the sub's change-order rate. */
export async function addChange(tx, ctx, id, input) {
  const c = await needSubcontract(tx, id);
  const title = text(input?.title, 200);
  if (!title) throw invalid('Enter what the change is.');
  const amount = input?.amountCents;
  if (!Number.isSafeInteger(amount) || Math.abs(amount) > MAX_CENTS) throw invalid('Enter the change amount, for example 1500 or -250.');
  const date = input?.changeDate || null;
  if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw invalid('Enter a valid date.');
  await tx.query('INSERT INTO subcontract_changes (company_id, subcontract_id, title, amount_cents, change_date) VALUES ($1, $2, $3, $4, $5)', [ctx.companyId, id, title, amount, date]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'subcontract.changed', target: `${c.jobName}: ${c.subName} ${title}` });
}

export async function listChanges(tx, id) {
  await needSubcontract(tx, id);
  return (await tx.query(`SELECT id, title, amount_cents::float8 AS "amountCents", to_char(change_date, 'YYYY-MM-DD') AS "changeDate" FROM subcontract_changes WHERE subcontract_id = $1 ORDER BY created_at`, [id])).rows;
}

/** The scope a bid is priced against and the PDF quote already on it (sent by the sub), for the quote reader. */
export async function quoteForReading(tx, inviteId) {
  const row = (await tx.query('SELECT b.scope, b.status, i.quote_base64 FROM bid_invites i JOIN bid_packages b ON b.id = i.package_id WHERE i.id = $1', [inviteId])).rows[0];
  if (!row) throw notFound();
  if (row.status !== 'open') throw new HttpError(409, 'bid_package_awarded', 'This trade is already awarded.');
  return { scope: row.scope, quoteBase64: row.quote_base64 };
}

/**
 * The daily reminder (src/worker.js, once a day): subs invited to an open trade whose bids are due within two
 * days, who have not bid or declined and were not reminded yet, get one e-mail. Only a scrambled copy of each link
 * is kept, so the reminder carries a fresh link and the old one stops working. Runs as the system, across
 * companies. @returns how many were sent (a count only, for the log)
 */
export async function runBidReminders({ db, mailer, origin, emailFor }) {
  const due = await withSystem(db, (tx) => tx.query(
    `SELECT i.id, i.company_id, s.name AS sub_name, s.email, b.trade, b.due_at, p.name AS job_name, c.name AS company_name
       FROM bid_invites i JOIN bid_packages b ON b.id = i.package_id JOIN subs s ON s.id = i.sub_id
       JOIN projects p ON p.id = b.project_id JOIN companies c ON c.id = i.company_id
      WHERE b.status = 'open' AND i.submitted_at IS NULL AND NOT i.declined AND i.reminded_at IS NULL AND s.email <> ''
        AND b.due_at > now() AND b.due_at <= now() + interval '2 days'`,
  ));
  let sent = 0;
  for (const r of due.rows) {
    const token = randomToken();
    await withSystem(db, async (tx) => tx.query(
      'UPDATE bid_invites SET token_hash = $2, reminded_at = now(), expires_at = GREATEST(expires_at, now() + make_interval(days => $3)) WHERE id = $1',
      [r.id, await sha256Hex(token), LINK_DAYS],
    ));
    const ok = await mailer.send(emailFor({
      to: r.email, companyName: r.company_name, subName: r.sub_name, trade: r.trade, jobName: r.job_name, reminder: true,
      due: new Date(r.due_at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' }),
      link: `${origin}/bid#${token}`, days: LINK_DAYS,
    }), r.company_id);
    if (ok) sent += 1;
  }
  return sent;
}

/**
 * The Bids screen (0056): open bids (or, lost = true, lost ones), newest due date first. People with money rights
 * also get each bid's estimate total and due date, its latest proposal (sent, viewed, change asked) and how its
 * trades out to subs stand; others see the names and places only.
 */
export async function listBids(tx, ctx, { lost = false } = {}) {
  const money = ctx.permissions.includes('financials.view');
  const rows = (await tx.query(
    `SELECT p.id, p.name, p.client_name AS "clientName", p.city, p.state, p.stage,
            p.lost_price_cents::float8 AS "lostPriceCents", p.lost_to AS "lostTo", p.lost_reason AS "lostReason", to_char(p.lost_on, 'YYYY-MM-DD') AS "lostOn",
            to_char(p.created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "addedOn"
       FROM projects p WHERE p.stage = $1 AND p.archived_at IS NULL ORDER BY p.created_at DESC`,
    [lost ? 'lost' : 'bid'],
  )).rows;
  if (!money || rows.length === 0) return rows;
  const ids = rows.map((r) => r.id);
  const est = new Map((await tx.query(
    `SELECT e.project_id, to_char(e.due_date, 'YYYY-MM-DD') AS "dueDate", e.kind,
            COALESCE((SELECT sum(l.bid_cents) FROM estimate_lines l WHERE l.estimate_id = e.id), 0)::float8 AS "totalCents"
       FROM estimates e WHERE e.project_id = ANY($1::uuid[])`,
    [ids],
  )).rows.map((r) => [r.project_id, r]));
  const prop = new Map((await tx.query(
    `SELECT DISTINCT ON (d.project_id) d.project_id, d.status, d.created_at AS "sentAt", d.viewed_at AS "viewedAt", d.change_request AS "changeRequest"
       FROM documents d WHERE d.project_id = ANY($1::uuid[]) AND d.kind = 'proposal' AND d.status <> 'void' ORDER BY d.project_id, d.created_at DESC`,
    [ids],
  )).rows.map((r) => [r.project_id, r]));
  const subsOf = new Map((await tx.query(
    `SELECT b.project_id, count(*)::int AS trades, count(*) FILTER (WHERE b.status = 'awarded')::int AS awarded,
            count(*) FILTER (WHERE b.status = 'open' AND (SELECT count(*) FROM bid_invites i WHERE i.package_id = b.id AND i.submitted_at IS NOT NULL) < 2)::int AS low
       FROM bid_packages b WHERE b.project_id = ANY($1::uuid[]) GROUP BY b.project_id`,
    [ids],
  )).rows.map((r) => [r.project_id, r]));
  return rows.map((r) => {
    const e = est.get(r.id);
    const p = prop.get(r.id);
    const s = subsOf.get(r.id);
    return { ...r, dueDate: e?.dueDate ?? null, kind: e?.kind ?? null, totalCents: e ? e.totalCents : null, proposal: p ? { status: p.status, sentAt: p.sentAt, viewedAt: p.viewedAt, changeRequest: p.changeRequest } : null, subs: s ? { trades: s.trades, awarded: s.awarded, low: s.low } : null };
  }).sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
}
