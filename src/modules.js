// src/modules.js
// The list of modules a plan can include and a company owner can switch on or
// off. Used by the API (src/app.js refuses a module's routes when it is off),
// by src/services/plans.js, and mirrored by the Modules card in public/app.js.
// The database repeats the keys in db/migrations/0018_plans_and_modules.sql.
//
// Jobs, schedule, crew, team and settings are the core of the app and are not
// modules: every plan has them and they cannot be switched off.

export const MODULES = [
  { key: 'documents', name: 'Documents and e-sign', about: 'Contracts, change orders, templates' },
  { key: 'payments', name: 'Payments and milestones', about: 'Contract, payments, costs, profit' },
  { key: 'checks', name: 'Check register', about: 'Checks tab' },
  // Invoices are raised from payment milestones, so they need that module.
  { key: 'invoicing', name: 'Invoicing', about: 'Needs Payments and milestones', needs: 'payments' },
  { key: 'alerts', name: 'Alerts and reminders', about: 'Clients, crew, owners' },
  { key: 'email', name: 'Email on jobs', about: 'An address for each job' },
  { key: 'quickbooks', name: 'QuickBooks', about: 'Not connected' },
  { key: 'bankfeed', name: 'Bank feed', about: 'Not connected' },
];

export const MODULE_KEYS = MODULES.map((m) => m.key);

/**
 * The modules a company can use right now: what its plan includes, less what
 * the owner switched off, less anything whose required module is missing.
 */
export function enabledModules(planModules, modulesOff) {
  const on = new Set((planModules ?? []).filter((k) => MODULE_KEYS.includes(k) && !(modulesOff ?? []).includes(k)));
  for (const m of MODULES) if (m.needs && !on.has(m.needs)) on.delete(m.key);
  return MODULE_KEYS.filter((k) => on.has(k));
}

// Which module owns an API path. Paths not listed belong to the core.
const ROUTES = [
  // Before payments: an invoice route under /api/payments/ belongs to invoicing.
  [/^\/api\/(settings\/invoicing$|payments\/[^/]+\/invoice$|projects\/[^/]+\/invoices$)/, 'invoicing'],
  [/^\/api\/(checks(\/|$)|projects\/[^/]+\/checks$)/, 'checks'],
  [/^\/api\/((documents|templates)(\/|$)|projects\/[^/]+\/documents$)/, 'documents'],
  [/^\/api\/(project-money$|payments\/|costs\/|receipts\/|supplier-receipts(\/|$)|projects\/[^/]+\/receipt-items$|settings\/milestones(\/|$)|projects\/[^/]+\/(money|payments|payments\/from-milestones|costs|receipts)$)/, 'payments'],
];

/** @returns {string|null} the module key a request path belongs to */
export function moduleForPath(path) {
  return ROUTES.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}
