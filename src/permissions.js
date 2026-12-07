// src/permissions.js
// What each person may do. This is the single list the API checks (src/app.js)
// and the screens will use to hide what a person cannot use. The database
// enforces the same rules again through row-level security (app_can() in
// db/migrations/0002_permission_grants.sql), so a mistake here cannot expose
// data on its own.
//
// Business rules:
//   * Owners can do everything.
//   * Only owners see or change company money (invoices, payments, card and
//     bank activity, job cost) by default.
//   * An owner can grant extra permissions to one specific person, for example
//     "see financials" for a bookkeeper. Grants are stored on that person's
//     membership (memberships.granted_permissions).
//   * Managing members and billing can never be granted. Only owners decide who
//     has access, so nobody can grant access to themselves.

// 'guest' is an outside collaborator (architect, subcontractor, owner's rep):
// sees only the jobs they are put on, never money, settings or the team
// list, and cannot be granted more (db/migrations/0023_outside_collaborators.sql).
export const ROLES = ['owner', 'office', 'pm', 'crew', 'guest'];

const MATRIX = {
  'projects.view': ['owner', 'office', 'pm', 'crew', 'guest'],
  'projects.edit': ['owner', 'office', 'pm'],
  'financials.view': ['owner'],
  'financials.edit': ['owner'],
  'settings.manage': ['owner', 'office'],
  'members.view': ['owner', 'office', 'pm', 'crew'],
  'members.manage': ['owner'],
  'connections.manage': ['owner'],
  'billing.manage': ['owner'],
  'audit.view': ['owner'],
};

export const PERMISSIONS = Object.keys(MATRIX);

/** Permissions an owner may hand to an individual member. */
export const GRANTABLE = ['projects.edit', 'financials.view', 'financials.edit', 'settings.manage', 'connections.manage', 'audit.view'];

/** Role default only, ignoring grants. False for unknown input (fail closed). */
export function can(role, permission) {
  return MATRIX[permission]?.includes(role) ?? false;
}

/** Role defaults only. */
export function permissionsFor(role) {
  return PERMISSIONS.filter((p) => can(role, p));
}

/**
 * Cleans a list of grants before it is stored: drops anything not grantable and
 * adds "view" wherever "edit" is granted, because editing money you cannot see
 * makes no sense.
 * @returns {string[] | null} null if the input is not a list of grantable permissions
 */
export function normalizeGrants(grants) {
  if (!Array.isArray(grants) || grants.some((g) => !GRANTABLE.includes(g))) return null;
  const set = new Set(grants);
  if (set.has('financials.edit')) set.add('financials.view');
  return GRANTABLE.filter((g) => set.has(g));
}

/** Role defaults plus this person's grants: what they may actually do. */
// jobScope 'assigned' (someone limited to the jobs they are on) never holds money rights, whatever was granted:
// the money tables are protected per company, not per job, so a money right would show them every job's money.
export function effectivePermissions(role, grants = [], jobScope = 'all') {
  if (!ROLES.includes(role)) return [];
  if (jobScope === 'assigned') grants = (grants ?? []).filter((g) => !String(g).startsWith('financials.'));
  // A guest never gets more than the role gives, whatever is stored.
  const granted = new Set(role === 'guest' ? [] : (grants ?? []).filter((g) => GRANTABLE.includes(g)));
  return PERMISSIONS.filter((p) => can(role, p) || granted.has(p));
}
