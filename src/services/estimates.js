// src/services/estimates.js
// Estimates: the bid for a job, kept line by line in the layout of the
// client's own bid form. Serves the Estimate tab of a job (public/app.js)
// through /api/projects/:id/estimate (src/app.js); reads and writes the
// estimates and estimate_lines tables (db/migrations/0028_estimates.sql).
//
// A form template is a fixed list of section > category > item lines. Starting
// an estimate copies the template's lines onto the job, so the form the client
// expects is always complete; the company fills in a bid amount and a comment
// per line and may add lines of its own. An Excel bid made outside Metivo on
// the same form is read in the browser and matched to these lines here.
//
// Money is whole cents. Who may see or change an estimate is decided by the
// row-level security policies (financials.view / financials.edit); the checks
// here only give a clearer answer than a database refusal would.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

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
    `SELECT id, template, kind, size_sf AS "sizeSf", to_char(due_date, 'YYYY-MM-DD') AS "dueDate" FROM estimates WHERE project_id = $1`,
    [projectId],
  )).rows[0];
  if (!e) return { estimate: null, templates };
  const lines = (await tx.query(
    `SELECT id, section, category, item, bid_cents::float8 AS "bidCents", comment, custom FROM estimate_lines WHERE estimate_id = $1 ORDER BY position`,
    [e.id],
  )).rows;
  return { estimate: { ...e, templateName: TEMPLATES[e.template]?.name ?? 'Custom', totalCents: lines.reduce((sum, l) => sum + l.bidCents, 0), lines }, templates };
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
    await tx.query('INSERT INTO estimate_lines (company_id, estimate_id, position, section, category, item) VALUES ($1, $2, $3, $4, $5, $6)', [ctx.companyId, id, position++, l.section, l.category, l.item]);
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
}

/** Saves the bid amount and comment of one line. */
export async function saveLine(tx, ctx, projectId, lineId, input) {
  const e = await needEstimate(tx, projectId);
  const saved = await tx.query('UPDATE estimate_lines SET bid_cents = $1, comment = $2 WHERE id = $3 AND estimate_id = $4 RETURNING id', [cents(input?.bidCents), text(input?.comment, 300), lineId, e.id]);
  if (saved.rows.length === 0) throw new HttpError(404, 'estimate_line_not_found');
  await tx.query('UPDATE estimates SET updated_at = now() WHERE id = $1', [e.id]);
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
  await tx.query(
    'INSERT INTO estimate_lines (company_id, estimate_id, position, section, category, item, bid_cents, comment, custom) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)',
    [ctx.companyId, e.id, position, near?.section ?? (text(input?.section, 120) || 'Other'), category, item, cents(input?.bidCents ?? 0), text(input?.comment, 300)],
  );
}

/** Removes a line the company added itself. The form's own lines stay (set them to $0 instead). */
export async function removeLine(tx, ctx, projectId, lineId) {
  const e = await needEstimate(tx, projectId);
  const gone = await tx.query('DELETE FROM estimate_lines WHERE id = $1 AND estimate_id = $2 AND custom RETURNING id', [lineId, e.id]);
  if (gone.rows.length === 0) throw new HttpError(409, 'estimate_line_fixed', "A line of the client's form cannot be removed. Set it to $0 instead.");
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
      await tx.query('UPDATE estimate_lines SET bid_cents = $1, comment = $2 WHERE id = $3', [bidCents, comment, lines[at].id]);
    } else if (bidCents > 0 && text(row?.category, 120) && text(row?.item, 200)) {
      await addLine(tx, ctx, projectId, { category: row.category, item: row.item, bidCents, comment });
      added += 1;
    }
  }
  if (matched === 0 && added === 0) throw invalid('No bid lines were found in that file.');
  const sizeSf = Number(input.sizeSf);
  if (Number.isInteger(sizeSf) && sizeSf > 0 && sizeSf <= 10000000) await tx.query('UPDATE estimates SET size_sf = $1 WHERE id = $2', [sizeSf, e.id]);
  await tx.query('UPDATE estimates SET updated_at = now() WHERE id = $1', [e.id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'estimate.imported', target: `${matched + added} lines` });
  return { matched, added };
}
