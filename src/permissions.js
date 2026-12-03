// src/permissions.js
// What each role may do. This is the single list the API checks (src/app.js)
// and the screens will use to hide what a person cannot use. The database
// enforces the same rules again through row-level security, so a mistake here
// cannot expose another role's data on its own.
//
// Business rule: crew see plans and schedules only. Company money (invoices,
// payments, card and bank activity, job cost) is for owner and office. PMs run
// projects but do not see company financials unless that is changed here.

export const ROLES = ['owner', 'office', 'pm', 'crew'];

const MATRIX = {
  'projects.view': ['owner', 'office', 'pm', 'crew'],
  'projects.edit': ['owner', 'office', 'pm'],
  'financials.view': ['owner', 'office'],
  'financials.edit': ['owner', 'office'],
  'settings.manage': ['owner', 'office'],
  'members.view': ['owner', 'office', 'pm', 'crew'],
  'members.manage': ['owner'],
  'connections.manage': ['owner'],
  'billing.manage': ['owner'],
  'audit.view': ['owner'],
};

export const PERMISSIONS = Object.keys(MATRIX);

/** @returns {boolean} false for unknown roles or permissions (fail closed). */
export function can(role, permission) {
  return MATRIX[permission]?.includes(role) ?? false;
}

/** @returns {string[]} every permission the role holds, for the /api/me payload. */
export function permissionsFor(role) {
  return PERMISSIONS.filter((p) => can(role, p));
}
