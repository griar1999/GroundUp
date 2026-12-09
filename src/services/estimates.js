// src/services/estimates.js
// Estimates: the bid for a job, kept line by line in the layout of the
// client's own bid form. Serves the Estimate tab of a job (public/app.js)
// through /api/projects/:id/estimate (src/app.js); reads and writes the
// estimates, estimate_lines and estimate_versions tables (db/migrations/0028_estimates.sql,
// 0053_estimate_pricing.sql), and reads the price book and markup rules (src/services/price-book.js).
//
// A form template is a fixed list of section > category > item lines. Starting
// an estimate copies the template's lines onto the job, so the form the client
// expects is always complete; the company fills in each line and may add lines
// of its own. A line is either a lump sum (an amount typed) or priced as
// quantity x unit cost, usually from the price book; its amount (bid_cents) is
// what the client's form shows. The two markup lines (job site material & labor,
// overhead & profit) can follow the company's rules, recalculated after every
// change. An Excel bid made outside Metivo on the same form is read in the
// browser and matched to these lines here.
//
// Money is whole cents. Who may see or change an estimate is decided by the
// row-level security policies (financials.view / financials.edit); the checks
// here only give a clearer answer than a database refusal would.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { getRules, setItemCost } from './price-book.js';

const invalid = (message) => new HttpError(400, 'invalid_estimate', message);
const MAX_CENTS = 100000000000;

// The UPS Store "Laser Lite Bid Estimate Form" (revision 5/4/2026): the lines a
// contractor fills in, in the form's own order and wording. Lines the form
// marks N/A for the contractor (work done by UPS vendors) are left out.
const UPS = {
  'Vanilla Shell / Preparation': {
    Demolition: ['Dumpster Cost and Permit', 'Additional Demolition Requirements'],
    Electrical: ['New Panel (if required per code/requirement)', 'Outlets / Receptacles', 'Light Switches/Timer/Photocell', 'Sign Circuit, Timer, Electric (if not existing)', 'Upgrade Panel - Relocation', 'Relocate Outlets & Switches', 'Keyless Entry / Low Voltage', 'Additional Electrical Requirements'],
    Data: ['Cat 6 Cabling (allow 16–19 drops). Add/deduct per drop', 'Data Boxes (patch panel & labeling)', 'Networking (to patch panel)', 'Additional Data Requirements'],
    Phone: ["Phone Jacks (3) required: consult, fax, and manager's desk", 'Additional Phone Requirements'],
    HVAC: ['New System', 'Relo Thermostat (where required)', 'Upgrade Existing', 'Add or Relocate Registers / Returns', 'Additional HVAC Requirements'],
    'Fire & Safety': ['New System', 'Relocate Existing Heads', 'Additional Requirements'],
    Restroom: ['New', 'Modify Existing', 'Addition of Mop Sink, Drinking Fountain', 'Additional Requirements'],
    Carpentry: ['New Demising Walls', 'Patch & Repair Drywall', 'Additional Requirements'],
    Ceiling: ['New Grid / Modifications (when applicable)', 'New Tiles (Armstrong Dune, Mineral Fiber ceiling tiles, suspended)', 'Additional Requirements'],
    Lighting: ['New 2 X 2 - 2x4 Lights', 'Installation Cost', 'Re-Lamping Light Fixtures', 'Additional Requirements'],
    Entry: ['New Store Front', 'Add or Relocate Store Window(s)', 'Magnetic Lock Required w/ Keyless Entry', 'Door Locks or Handles', 'Alarm Systems', 'Additional Requirements'],
    Painting: ['Painting (including restroom)', 'Additional Requirements'],
    Miscellaneous: ['Miscellaneous'],
  },
  'Installation / General Construction': {
    'Cabinetry installation': ['Cabinetry Installation Only', 'Labor to unload truck', 'Additional Misc. Items'],
    Ceiling: ['Digital Monitor Header Installation'],
    Lighting: ['Lighting Fixtures (provided by vendor)'],
    Entry: ['Installing Keyless Entry System'],
    'Security Gate': ['Gate Header Construction'],
    'Interior Graphics': ['Graphics Installation (by GC)'],
    'Opaque Window Film': ['Window Film Installation (by GC)'],
    'Luxury Vinyl Tile (Materials provided by other)': ['LVT - Installation Only', 'Self Leveling (if required, include cost)', 'Moisture test (if required, include cost)', 'Cove Base - Installation Only'],
    'Conventional Framing': ['Partitions (add linear ft. in comments)', 'Gate Pocket', 'Furr-out Drywall', 'Additional Requirements'],
    'Trash / Clean up - Area Preparation': ['Trash / Clean Up'],
    'Job site material & labor': ['Job Site Material & Labor'],
    Permitting: ['Plan Submission to Building Department', 'Permit and Pickup Fee', "Architect's Fee (AF only)"],
    'Contractor Overhead & Profit': ['Contractor Overhead'],
    Miscellaneous: ['Miscellaneous'],
  },
  Miscellaneous: { Miscellaneous: ['Miscellaneous'] },
};

// The UPS form's markup lines, which follow the company's markup rules on a new estimate.
const RULE_LINES = { 'Job Site Material & Labor': 'jsml', 'Contractor Overhead': 'ohp' };

const flatten = (form) => Object.entries(form).flatMap(([section, cats]) => Object.entries(cats).flatMap(([category, items]) => items.map((item) => ({ section, category, item }))));

/** The forms an estimate can start from. "blank" has no lines: the company adds its own. */
export const TEMPLATES = {
  'ups-laser-lite': { name: 'UPS Laser Lite form', lines: flatten(UPS) },
  blank: { name: 'Blank', lines: [] },
};

async function findEstimate(tx, projectId) {
  return (await tx.query('SELECT id, template FROM estimates WHERE project_id = $1', [projectId])).rows[0] ?? null;
}
async function needEstimate(tx, projectId) {
  const found = await findEstimate(tx, projectId);
  if (!found) throw new HttpError(404, 'estimate_not_found');
  return found;
}
function cents(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CENTS) throw invalid('Enter an amount of $0 or more.');
  return value;
}
const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** The job's estimate with its lines in form order, or { templates } to choose from when there is none yet. */
export async function getEstimate(tx, projectId) {
  const templates = Object.entries(TEMPLATES).map(([key, t]) => ({ key, name: t.name }));
  const e = (await tx.query(
    `SELECT id, template, kind, version, size_sf AS "sizeSf", to_char(due_date, 'YYYY-MM-DD') AS "dueDate" FROM estimates WHERE project_id = $1`,
    [projectId],
  )).rows[0];
  if (!e) return { estimate: null, templates };
  const lines = (await tx.query(
    `SELECT id, section, category, item, bid_cents::float8 AS "bidCents", comment, custom, qty::float8 AS qty, unit,
            unit_cost_cents::float8 AS "unitCostCents", source, price_item_id AS "priceItemId", sheet, rule
       FROM estimate_lines WHERE estimate_id = $1 ORDER BY position`,
    [e.id],
  )).rows;
  const versions = (await tx.query(
    `SELECT version, kind, total_cents::float8 AS "totalCents", to_char(created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "savedOn"
       FROM estimate_versions WHERE estimate_id = $1 ORDER BY version DESC`,
    [e.id],
  )).rows;
  // Cost = the work; markup = the two markup lines (whatever their amounts came from).
  const totalCents = lines.reduce((sum, l) => sum + l.bidCents, 0);
  const markupCents = lines.filter((l) => l.rule).reduce((sum, l) => sum + l.bidCents, 0);
  return { estimate: { ...e, templateName: TEMPLATES[e.template]?.name ?? 'Custom', totalCents, markupCents, costCents: totalCents - markupCents, lines, versions, rules: await getRules(tx) }, templates };
}

/** Every visible job's estimate in one line, for the Jobs cards: total, budget or firm, bid due date. */
export async function listEstimates(tx) {
  return (await tx.query(
    `SELECT e.project_id AS "projectId", e.kind, to_char(e.due_date, 'YYYY-MM-DD') AS "dueDate",
            COALESCE((SELECT sum(l.bid_cents) FROM estimate_lines l WHERE l.estimate_id = e.id), 0)::float8 AS "totalCents"
       FROM estimates e`,
  )).rows;
}

/** Starts the job's estimate by copying a form's lines onto it. */
export async function startEstimate(tx, ctx, projectId, input) {
  const template = TEMPLATES[input?.template];
  if (!template) throw invalid('Choose a form to start from.');
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  if (await findEstimate(tx, projectId)) throw new HttpError(409, 'estimate_exists', 'This job already has an estimate.');
  const id = (await tx.query(
    'INSERT INTO estimates (company_id, project_id, template, created_by) VALUES ($1, $2, $3, $4) RETURNING id',
    [ctx.companyId, projectId, input.template, ctx.userId],
  )).rows[0].id;
  let position = 0;
  for (const l of template.lines) {
    const rule = RULE_LINES[l.item] ?? null;
    await tx.query(
      'INSERT INTO estimate_lines (company_id, estimate_id, position, section, category, item, rule, source) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [ctx.companyId, id, position++, l.section, l.category, l.item, rule, rule ? 'rule' : 'manual'],
    );
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'estimate.started', target: job.name });
}

/** Saves budget/firm, the size in square feet and the bid due date. */
export async function saveHeader(tx, ctx, projectId, input) {
  const e = await needEstimate(tx, projectId);
  if (!['budget', 'firm'].includes(input?.kind)) throw invalid('Choose budget or firm.');
  const sizeSf = input.sizeSf === null || input.sizeSf === '' || input.sizeSf === undefined ? null : Number(input.sizeSf);
  if (sizeSf !== null && (!Number.isInteger(sizeSf) || sizeSf < 1 || sizeSf > 10000000)) throw invalid('Enter the size in whole square feet.');
  const dueDate = input.dueDate || null;
  if (dueDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) throw invalid('Enter a valid due date.');
  await tx.query('UPDATE estimates SET kind = $1, size_sf = $2, due_date = $3, updated_at = now() WHERE id = $4', [input.kind, sizeSf, dueDate, e.id]);
  await applyRules(tx, e.id);
}

const SOURCES = ['manual', 'book', 'sub', 'alw', 'rule', 'excl'];

// A quantity: a number from 0 to 10,000,000 with at most two decimals (the column is numeric(12,2)).
function quantity(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10000000 || Math.round(value * 100) !== value * 100) throw invalid('Enter the quantity as a number, for example 14 or 2.5.');
  return value;
}

/**
 * Works out what a line holds from what was sent. Priced (quantity and unit cost both given): the amount is
 * quantity x unit cost, rounded to the cent. Excluded: $0. Rule: the markup rule sets the amount afterwards.
 * Otherwise the amount typed. Only a markup line can follow a rule.
 */
async function pricing(tx, input, rule) {
  const source = input?.source === undefined ? (input?.priceItemId ? 'book' : 'manual') : input.source;
  if (!SOURCES.includes(source)) throw invalid('Choose where the price came from.');
  if (source === 'rule' && !rule) throw invalid('Only a markup line can follow the markup rules.');
  const priceItemId = input?.priceItemId || null;
  if (priceItemId !== null) {
    if (typeof priceItemId !== 'string' || !/^[0-9a-f-]{36}$/i.test(priceItemId) || (await tx.query('SELECT 1 FROM price_items WHERE id = $1', [priceItemId])).rows.length === 0) throw invalid('That price book item no longer exists.');
  }
  const priced = input?.qty !== undefined && input?.qty !== null && input?.unitCostCents !== undefined && input?.unitCostCents !== null;
  const qty = priced ? quantity(input.qty) : null;
  const unitCostCents = priced ? cents(input.unitCostCents) : null;
  let bidCents = 0;
  if (source === 'excl' || source === 'rule') bidCents = 0;
  else if (priced) bidCents = Math.round(qty * unitCostCents);
  else bidCents = cents(input?.bidCents ?? 0);
  if (bidCents > MAX_CENTS) throw invalid('That amount is too large.');
  return { source, priceItemId, qty: source === 'excl' ? null : qty, unit: priced && source !== 'excl' ? text(input?.unit, 12) || 'ea' : null, unitCostCents: source === 'excl' ? null : unitCostCents, bidCents, sheet: text(input?.sheet, 40) };
}

/**
 * Sets the amounts of the markup lines that follow the company's rules (source = 'rule'), from the rest of the
 * estimate: job site material & labor = size x rate per square foot, at least the minimum; overhead & profit =
 * its percentage of everything else (the work plus job site material & labor), at least the minimum. With no
 * work priced yet both are $0, so an empty form does not show a bid. Rounded to the cent.
 */
export async function applyRules(tx, estimateId) {
  const lines = (await tx.query('SELECT id, rule, source, bid_cents::float8 AS bid FROM estimate_lines WHERE estimate_id = $1', [estimateId])).rows;
  if (!lines.some((l) => l.rule && l.source === 'rule')) return;
  const r = await getRules(tx);
  const sizeSf = (await tx.query('SELECT size_sf FROM estimates WHERE id = $1', [estimateId])).rows[0]?.size_sf ?? null;
  const work = lines.filter((l) => !l.rule).reduce((sum, l) => sum + l.bid, 0);
  const set = async (l, value) => { if (l.bid !== value) await tx.query('UPDATE estimate_lines SET bid_cents = $1 WHERE id = $2', [value, l.id]); l.bid = value; };
  for (const l of lines.filter((x) => x.rule === 'jsml' && x.source === 'rule')) await set(l, work > 0 ? Math.max(r.jsmlMinCents, (sizeSf ?? 0) * r.jsmlCentsPerSf) : 0);
  const jsml = lines.filter((l) => l.rule === 'jsml').reduce((sum, l) => sum + l.bid, 0);
  for (const l of lines.filter((x) => x.rule === 'ohp' && x.source === 'rule')) await set(l, work > 0 ? Math.max(r.ohpMinCents, Math.round(((work + jsml) * r.ohpBp) / 10000)) : 0);
}

/**
 * Saves one line: { bidCents, comment } for a lump sum, or { qty, unit, unitCostCents, priceItemId, source,
 * sheet, comment }; updateBook = true also sets the price book item's unit cost to this one.
 */
export async function saveLine(tx, ctx, projectId, lineId, input) {
  const e = await needEstimate(tx, projectId);
  const line = (await tx.query('SELECT rule FROM estimate_lines WHERE id = $1 AND estimate_id = $2', [lineId, e.id])).rows[0];
  if (!line) throw new HttpError(404, 'estimate_line_not_found');
  const p = await pricing(tx, input, line.rule);
  await tx.query(
    `UPDATE estimate_lines SET bid_cents = $1, comment = $2, qty = $3, unit = $4, unit_cost_cents = $5, source = $6, price_item_id = $7, sheet = $8 WHERE id = $9`,
    [p.bidCents, text(input?.comment, 300), p.qty, p.unit, p.unitCostCents, p.source, p.priceItemId, p.sheet, lineId],
  );
  if (input?.updateBook === true && p.priceItemId && p.unitCostCents !== null) await setItemCost(tx, p.priceItemId, p.unitCostCents);
  await applyRules(tx, e.id);
  await tx.query('UPDATE estimates SET updated_at = now() WHERE id = $1', [e.id]);
}

/**
 * Saves the estimate as it stands as a numbered version (kept whole), and starts the next number. With
 * kind = 'firm' or 'budget' the estimate then carries on as that kind: a BUDGET bid is kept when the FIRM
 * one is made from it.
 */
export async function saveVersion(tx, ctx, projectId, input) {
  const e = await needEstimate(tx, projectId);
  const kind = input?.kind;
  if (kind !== undefined && !['budget', 'firm'].includes(kind)) throw invalid('Choose budget or firm.');
  const head = (await tx.query('SELECT version, kind FROM estimates WHERE id = $1', [e.id])).rows[0];
  if (head.version >= 1000) throw invalid('This estimate has reached its last version number.');
  const lines = (await tx.query(
    `SELECT section, category, item, bid_cents::float8 AS "bidCents", comment, qty::float8 AS qty, unit, unit_cost_cents::float8 AS "unitCostCents", source, sheet
       FROM estimate_lines WHERE estimate_id = $1 ORDER BY position`,
    [e.id],
  )).rows;
  const total = lines.reduce((sum, l) => sum + l.bidCents, 0);
  await tx.query(
    'INSERT INTO estimate_versions (company_id, estimate_id, version, kind, total_cents, lines, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [ctx.companyId, e.id, head.version, head.kind, total, JSON.stringify(lines), ctx.userId],
  );
  await tx.query('UPDATE estimates SET version = version + 1, kind = $1, updated_at = now() WHERE id = $2', [kind ?? head.kind, e.id]);
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'estimate.version_saved', target: `${job?.name ?? ''} v${head.version}` });
  return { version: head.version + 1 };
}

/** One saved version's lines, as they stood. */
export async function getVersion(tx, projectId, version) {
  const e = await needEstimate(tx, projectId);
  const v = (await tx.query(
    `SELECT version, kind, total_cents::float8 AS "totalCents", lines, to_char(created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "savedOn" FROM estimate_versions WHERE estimate_id = $1 AND version = $2`,
    [e.id, version],
  )).rows[0];
  if (!v) throw new HttpError(404, 'estimate_version_not_found');
  return v;
}

/** Adds a line of the company's own under a category (an existing one, or a new one at the end). */
export async function addLine(tx, ctx, projectId, input) {
  const e = await needEstimate(tx, projectId);
  const category = text(input?.category, 120);
  const item = text(input?.item, 200);
  if (!category || !item) throw invalid('Enter a category and an item.');
  // Next to the last line of the same category, so the form keeps its order.
  const near = (await tx.query('SELECT section, position FROM estimate_lines WHERE estimate_id = $1 AND lower(category) = lower($2) AND section = COALESCE($3, section) ORDER BY position DESC LIMIT 1', [e.id, category, text(input?.section, 120) || null])).rows[0];
  const last = (await tx.query('SELECT COALESCE(max(position), -1) AS p FROM estimate_lines WHERE estimate_id = $1', [e.id])).rows[0].p;
  const position = near ? near.position + 1 : last + 1;
  if (near) await tx.query('UPDATE estimate_lines SET position = position + 1 WHERE estimate_id = $1 AND position >= $2', [e.id, position]);
  const p = await pricing(tx, input, null);
  await tx.query(
    `INSERT INTO estimate_lines (company_id, estimate_id, position, section, category, item, bid_cents, comment, custom, qty, unit, unit_cost_cents, source, price_item_id, sheet)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10, $11, $12, $13, $14)`,
    [ctx.companyId, e.id, position, near?.section ?? (text(input?.section, 120) || 'Other'), category, item, p.bidCents, text(input?.comment, 300), p.qty, p.unit, p.unitCostCents, p.source, p.priceItemId, p.sheet],
  );
  await applyRules(tx, e.id);
}

/** Removes a line the company added itself. The form's own lines stay (set them to $0 instead). */
export async function removeLine(tx, ctx, projectId, lineId) {
  const e = await needEstimate(tx, projectId);
  const gone = await tx.query('DELETE FROM estimate_lines WHERE id = $1 AND estimate_id = $2 AND custom RETURNING id', [lineId, e.id]);
  if (gone.rows.length === 0) throw new HttpError(409, 'estimate_line_fixed', "A line of the client's form cannot be removed. Set it to $0 instead.");
  await applyRules(tx, e.id);
}

/** Removes the whole estimate from the job. */
export async function removeEstimate(tx, ctx, projectId) {
  const e = await needEstimate(tx, projectId);
  const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
  await tx.query('DELETE FROM estimates WHERE id = $1', [e.id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'estimate.removed', target: job?.name ?? '' });
}

// Form wording differs a little between files ("Relo thermostate", extra notes
// in brackets, runs of spaces), so lines are matched on the words before the
// first bracket or colon, letters and digits only.
const key = (s) => String(s ?? '').split(/[(:]/)[0].toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Fills the estimate from the rows of an Excel bid on the same form, read in
 * the browser. Rows are matched to lines in form order, because the form
 * repeats category names (Ceiling, Lighting, Entry, Miscellaneous). A row with
 * money that matches no line is added as the company's own line, so no
 * dollar of the bid is dropped.
 * @param input { rows: [{ category, item, bidCents, comment }], sizeSf? }
 * @returns {{ matched: number, added: number }}
 */
export async function importRows(tx, ctx, projectId, input) {
  const e = await needEstimate(tx, projectId);
  const rows = Array.isArray(input?.rows) ? input.rows.slice(0, 500) : [];
  if (rows.length === 0) throw invalid('No bid lines were found in that file.');
  const lines = (await tx.query('SELECT id, category, item FROM estimate_lines WHERE estimate_id = $1 ORDER BY position', [e.id])).rows;
  const used = new Set();
  let from = 0;
  let matched = 0;
  let added = 0;
  for (const row of rows) {
    const bidCents = cents(row?.bidCents ?? 0);
    const comment = text(row?.comment, 300);
    const same = (l, i) => !used.has(i) && key(l.category) === key(row.category) && key(l.item) === key(row.item);
    let at = lines.findIndex((l, i) => i >= from && same(l, i));
    if (at < 0) at = lines.findIndex(same);
    if (at >= 0) {
      used.add(at);
      from = at + 1;
      matched += 1;
      // The file's amount wins: the line becomes a lump sum typed in (a markup line stops following the rule).
      await tx.query("UPDATE estimate_lines SET bid_cents = $1, comment = $2, qty = NULL, unit = NULL, unit_cost_cents = NULL, source = 'manual' WHERE id = $3", [bidCents, comment, lines[at].id]);
    } else if (bidCents > 0 && text(row?.category, 120) && text(row?.item, 200)) {
      await addLine(tx, ctx, projectId, { category: row.category, item: row.item, bidCents, comment });
      added += 1;
    }
  }
  if (matched === 0 && added === 0) throw invalid('No bid lines were found in that file.');
  const sizeSf = Number(input.sizeSf);
  if (Number.isInteger(sizeSf) && sizeSf > 0 && sizeSf <= 10000000) await tx.query('UPDATE estimates SET size_sf = $1 WHERE id = $2', [sizeSf, e.id]);
  await applyRules(tx, e.id);
  await tx.query('UPDATE estimates SET updated_at = now() WHERE id = $1', [e.id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'estimate.imported', target: `${matched + added} lines` });
  return { matched, added };
}
