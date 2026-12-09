// src/services/price-book.js
// The company's price book and markup rules, used to price estimate lines. Serves Settings > Price book and the
// line sheet of a job's Estimate tab (public/app.js) through /api/price-items and /api/estimate-rules
// (src/app.js); reads and writes price_items and estimate_rules (db/migrations/0053_estimate_pricing.sql), and
// reads estimate_lines for how often and at what cost each item was used. src/services/estimates.js applies the
// rules to an estimate's markup lines.
//
// Money is whole cents. Everything here is money: financials.view to read, financials.edit to change (the routes
// check, and row-level security checks again).

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

const invalid = (message) => new HttpError(400, 'invalid_price_item', message);
const MAX_CENTS = 100000000000;
const text = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

// The rules a company has until it saves its own: job site material & labor $12.50 per square foot with a $10,000
// minimum, overhead & profit 15% with a $10,000 minimum, as on the company's past UPS Elite Bids.
export const DEFAULT_RULES = { jsmlCentsPerSf: 1250, jsmlMinCents: 1000000, ohpBp: 1500, ohpMinCents: 1000000 };
// The exclusions a proposal lists until the company writes its own (Settings > Price book), one per line: the
// standing exclusions of the company's UPS bids.
export const DEFAULT_EXCLUSIONS = 'Permit fees (TBD)\nKeyless entry\nFire alarm\nTitle 24 testing\nHazardous materials\nStructural work';

// What a new company starts with: the recurring prices of the past UPS Elite Bids [name, category, unit, cents,
// assembly]. The same list is inserted for existing companies by 0053.
export const STARTER_PRICES = [
  ['Dumpster', 'Demolition', 'ea', 330000, false], ['Demolition', 'Demolition', 'ls', 625000, false],
  ['Framing', 'Carpentry', 'ls', 275000, false], ['Patch & repair drywall', 'Carpentry', 'ls', 150000, false],
  ['Ceiling tiles', 'Ceiling', 'ls', 150000, false], ['2x4 LED, new', 'Lighting', 'ea', 12500, false],
  ['2x4 LED, relocate', 'Lighting', 'ea', 20000, false], ['EM unit', 'Lighting', 'ea', 25000, false],
  ['Outlets', 'Electrical', 'ls', 225000, false], ['Cord reel BH-J26', 'Electrical', 'ea', 80000, false],
  ['Cat6 cabling', 'Data', 'ls', 160000, false], ['Data boxes', 'Data', 'ls', 150000, false],
  ['Networking', 'Data', 'ls', 150000, false], ['Phone jacks', 'Phone', 'ls', 50000, false],
  ['Thermostat relocation', 'HVAC', 'ea', 15000, false], ['HVAC register', 'HVAC', 'ea', 70000, false],
  ['Fire head relocation', 'Fire & Safety', 'ls', 150000, false], ['Restroom, new', 'Restroom', 'ls', 1000000, true],
  ['Restroom, modify', 'Restroom', 'ls', 250000, false], ['Paint', 'Painting', 'sf', 400, false],
  ['LVT install', 'Flooring', 'sf', 350, false], ['Cove base', 'Flooring', 'sf', 50, false],
  ['Cabinetry install', 'Cabinetry', 'ls', 600000, false], ['Unload truck', 'Cabinetry', 'ls', 200000, false],
  ['Monitor header', 'Ceiling', 'ls', 100000, false], ['Graphics install', 'Graphics', 'ls', 300000, false],
  ['Window film', 'Graphics', 'ls', 200000, false], ['Trash / clean up', 'Clean up', 'ls', 150000, false],
  ['PM miscellaneous', 'Miscellaneous', 'ls', 100000, false],
];

function cents(value, message = 'Enter an amount of $0 or more.') {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CENTS) throw invalid(message);
  return value;
}

/** The markup rules in force for this company (its own, or the defaults). */
export async function getRules(tx) {
  const r = (await tx.query(
    `SELECT jsml_cents_per_sf AS "jsmlCentsPerSf", jsml_min_cents::float8 AS "jsmlMinCents", ohp_bp AS "ohpBp", ohp_min_cents::float8 AS "ohpMinCents", exclusions FROM estimate_rules`,
  )).rows[0];
  return r ? { ...r, exclusions: r.exclusions ?? DEFAULT_EXCLUSIONS } : { ...DEFAULT_RULES, exclusions: DEFAULT_EXCLUSIONS };
}

/** Saves the company's markup rules. */
export async function saveRules(tx, ctx, input) {
  const r = {
    jsmlCentsPerSf: cents(input?.jsmlCentsPerSf, 'Enter the cost per square foot.'),
    jsmlMinCents: cents(input?.jsmlMinCents, 'Enter the minimum.'),
    ohpBp: input?.ohpBp,
    ohpMinCents: cents(input?.ohpMinCents, 'Enter the minimum.'),
  };
  if (!Number.isInteger(r.ohpBp) || r.ohpBp < 0 || r.ohpBp > 10000) throw invalid('Enter overhead and profit as a percentage from 0 to 100.');
  if (r.jsmlCentsPerSf > 10000000) throw invalid('Enter the cost per square foot.');
  // Exclusions are optional in the call: left out, the saved list (or the default) stays.
  let exclusions = null;
  if (input?.exclusions !== undefined) {
    if (typeof input.exclusions !== 'string' || input.exclusions.length > 2000) throw invalid('The exclusions can be up to 2,000 characters.');
    exclusions = input.exclusions.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  }
  await tx.query(
    `INSERT INTO estimate_rules (company_id, jsml_cents_per_sf, jsml_min_cents, ohp_bp, ohp_min_cents, exclusions) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (company_id) DO UPDATE SET jsml_cents_per_sf = $2, jsml_min_cents = $3, ohp_bp = $4, ohp_min_cents = $5,
       exclusions = CASE WHEN $7 THEN $6 ELSE estimate_rules.exclusions END, updated_at = now()`,
    [ctx.companyId, r.jsmlCentsPerSf, r.jsmlMinCents, r.ohpBp, r.ohpMinCents, exclusions, input?.exclusions !== undefined],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'estimate_rules.saved', target: '' });
}

/**
 * The price book, by category then name, each item with how many estimates use it and, for the line sheet, the
 * unit costs of its last three uses on other estimates; plus the markup rules.
 */
export async function listItems(tx) {
  const items = (await tx.query(
    `SELECT p.id, p.name, p.category, p.unit, p.unit_cost_cents::float8 AS "unitCostCents", p.assembly,
            (SELECT count(DISTINCT l.estimate_id)::int FROM estimate_lines l WHERE l.price_item_id = p.id) AS "usedOn",
            COALESCE((SELECT array_agg(c ORDER BY at DESC) FROM (
               SELECT l.unit_cost_cents::float8 AS c, e.updated_at AS at FROM estimate_lines l JOIN estimates e ON e.id = l.estimate_id
                WHERE l.price_item_id = p.id AND l.unit_cost_cents IS NOT NULL ORDER BY e.updated_at DESC LIMIT 3) recent), '{}') AS "recentCents"
       FROM price_items p ORDER BY lower(p.category), lower(p.name)`,
  )).rows;
  return { items, rules: await getRules(tx) };
}

function readItem(input) {
  const item = {
    name: text(input?.name, 120),
    category: text(input?.category, 60),
    unit: text(input?.unit, 12) || 'ea',
    unitCostCents: cents(input?.unitCostCents ?? 0),
    assembly: input?.assembly === true,
  };
  if (!item.name) throw invalid('Enter the name.');
  return item;
}

const duplicate = (err) => {
  if (err?.code === '23505') throw new HttpError(409, 'price_item_exists', 'The price book already has an item with that name.');
  throw err;
};

/** Adds an item to the price book; returns it. */
export async function createItem(tx, ctx, input) {
  const i = readItem(input);
  const made = (await tx.query(
    `INSERT INTO price_items (company_id, name, category, unit, unit_cost_cents, assembly) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, name, category, unit, unit_cost_cents::float8 AS "unitCostCents", assembly`,
    [ctx.companyId, i.name, i.category, i.unit, i.unitCostCents, i.assembly],
  ).catch(duplicate)).rows[0];
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'price_item.created', target: i.name });
  return { ...made, usedOn: 0, recentCents: [] };
}

/** Changes an item. Estimates already priced keep their own unit costs. */
export async function updateItem(tx, ctx, id, input) {
  const i = readItem(input);
  const saved = await tx.query(
    'UPDATE price_items SET name = $1, category = $2, unit = $3, unit_cost_cents = $4, assembly = $5, updated_at = now() WHERE id = $6 RETURNING id',
    [i.name, i.category, i.unit, i.unitCostCents, i.assembly, id],
  ).catch(duplicate);
  if (saved.rows.length === 0) throw new HttpError(404, 'price_item_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'price_item.updated', target: i.name });
}

/** Sets only an item's unit cost (from an estimate line: "Update price book"). */
export async function setItemCost(tx, id, unitCostCents) {
  await tx.query('UPDATE price_items SET unit_cost_cents = $1, updated_at = now() WHERE id = $2', [cents(unitCostCents), id]);
}

/** Removes an item. Lines priced from it keep their numbers and lose only the link. */
export async function deleteItem(tx, ctx, id) {
  const gone = await tx.query('DELETE FROM price_items WHERE id = $1 RETURNING name', [id]);
  if (gone.rows.length === 0) throw new HttpError(404, 'price_item_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'price_item.deleted', target: gone.rows[0].name });
}

/** Gives a new company the starter price book. */
export async function seedPrices(tx, companyId) {
  for (const [name, category, unit, unitCostCents, assembly] of STARTER_PRICES) {
    await tx.query('INSERT INTO price_items (company_id, name, category, unit, unit_cost_cents, assembly) VALUES ($1, $2, $3, $4, $5, $6)', [companyId, name, category, unit, unitCostCents, assembly]);
  }
}
