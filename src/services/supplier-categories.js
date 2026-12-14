// src/services/supplier-categories.js
// Sorts suppliers into categories for Money > Items > Suppliers (public/app.js itemsScreen): Hotels, Permit Fees,
// Materials & Supplies and so on (owner, 2026-12-14). Used by src/services/receipts.js directory. Reads and writes
// supplier_categories (0068) through PUT /api/suppliers/category (src/app.js).
//
// How a supplier gets its category, first match wins:
//   1. a person moved it (supplier_categories);
//   2. its name says what it is ("Comfort Inn", "City Of", "Arco", "Sunbelt Rentals");
//   3. most of its card charges are filed under a category that says it (Lodging, Permit, Fuel, Meal, Material...);
//   4. Other.
// The name comes first because the sheet's own category is sometimes a slip (a pizza place filed under Fuel).

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

/** The categories, in the order the screen shows them. */
export const SUPPLIER_CATEGORIES = [
  'Hotels', 'Permit Fees', 'Materials & Supplies', 'Equipment & Vehicle Rental', 'Fuel', 'Meals', 'Dumpsters & Waste',
  'Software & Subscriptions', 'Printing & Office', 'Bank & Card Fees', 'Other',
];

// By name. Words are matched on the name in lower case; \b keeps "inn" from matching "dinner".
const BY_NAME = [
  ['Hotels', /\b(inn|hotel|suites?|stes|motel|lodge|resort|hilton|marriott|hampton|holiday|best western|doubletree|double tree|embassy|homewood|kimpton|hyatt|sheraton|westin|la quinta|super 8|choice privileges)\b/],
  // "Bldgpermcv" is a building permit; "Foundation Bldg" is a materials supplier, so "bldg" alone is not enough.
  ['Permit Fees', /\b(city of|county|permits?|building dept|dpw|fire|lacofd|la city|planning|inspection)\b|bldgperm/],
  ['Equipment & Vehicle Rental', /\b(rentals?|enterprise|u-haul|uhaul|hertz|avis|budget truck|sunbelt|united rentals|gci equipment)\b/],
  ['Dumpsters & Waste', /\b(dumpster|waste|disposal|trash|recycl)/],
  ['Fuel', /\b(arco|chevron|shell|valero|mobil|exxon|76|circle ?k|7-eleven|quiktrip|conserv fuel|gas station)\b/],
  ['Meals', /\b(pizza|taco|deli|cafe|coffee|starbucks|mcdonald|in-n-out|kfc|burger|burros|restaurants?|grill|olive garden|panda|wendy|carls|jack in|chili|noodl|teriyaki|habit|togo|pub|ristorante|dhaba|compadres|round table|bjs|subway|chipotle|denny|ihop|mexican|supermarket|vons|albertsons|sprouts)/],
  ['Software & Subscriptions', /\b(anthropic|claude|grok|openai|dropbox|busybusy|konstructiq|spectrum|internet|subscription|software|microsoft|google|adobe|daily report)\b/],
  ['Printing & Office', /\b(blueprint|graphics|print|ups store|office depot|staples|fedex office)\b|reprosys|\brepro/],
  ['Bank & Card Fees', /\b(interest charge|membership fee|renewal membership|return payment|late fee|elavon|elvn|paymentus)\b/],
  ['Materials & Supplies', /\b(lowe'?s|home ?depot|ferguson|platt|white cap|steeler|pace|ced|supply|supplies|electric|plumbing|hardware|grainger|harbor freight|floor|sherwin|amazon|wal-?mart|sam'?s club|costco|abc supply|unistrut|tools?)\b/],
];

// By the categories its card charges are filed under (the AMEX tab's category column; any case).
const BY_CHARGE = [
  ['Hotels', /lodg|hotel/i], ['Permit Fees', /permit/i], ['Fuel', /fuel|gas/i], ['Meals', /meal|food/i],
  ['Equipment & Vehicle Rental', /rental/i], ['Software & Subscriptions', /subscri|inter?net|software/i], ['Materials & Supplies', /material|suppl/i],
];

/** The category a supplier falls in on its own, from its name and its purchases' categories. */
export function autoCategory(name, purchases = []) {
  const lower = String(name ?? '').toLowerCase();
  for (const [category, test] of BY_NAME) if (test.test(lower)) return category;
  const counts = new Map();
  for (const p of purchases) {
    const hit = BY_CHARGE.find(([, test]) => test.test(p.category ?? ''));
    if (hit) counts.set(hit[0], (counts.get(hit[0]) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : 'Other';
}

/** The categories people chose, by supplier key. */
export async function chosenCategories(tx) {
  return new Map((await tx.query('SELECT supplier_key AS key, category FROM supplier_categories')).rows.map((r) => [r.key, r.category]));
}

/**
 * A person moves a supplier to a category; an empty category puts it back to the automatic one.
 * `key` is the supplier's key as the Suppliers list gives it.
 */
export async function setCategory(tx, ctx, { key, name, category }) {
  const k = String(key ?? '').trim();
  if (!/^[a-z0-9]{1,200}$/.test(k)) throw new HttpError(400, 'invalid_supplier', 'Choose a supplier.');
  const c = String(category ?? '').trim();
  if (c && !SUPPLIER_CATEGORIES.includes(c)) throw new HttpError(400, 'invalid_category', 'Choose one of the categories.');
  if (c) {
    await tx.query(
      `INSERT INTO supplier_categories (company_id, supplier_key, category, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, supplier_key) DO UPDATE SET category = EXCLUDED.category, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [ctx.companyId, k, c, ctx.userId],
    );
  } else {
    await tx.query('DELETE FROM supplier_categories WHERE supplier_key = $1', [k]);
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'supplier.category_set', target: String(name ?? k).slice(0, 120), detail: { category: c || 'automatic' } });
  return { ok: true };
}
