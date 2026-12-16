// src/db/tenant.js
// The only two ways the application talks to the database.
//
//   withTenant(db, ctx, fn)  Runs fn inside a transaction that is locked to one
//                            company. Postgres row-level security (see
//                            db/migrations/0001_foundation.sql) then hides every
//                            other company's rows, even from a query that
//                            forgets its WHERE clause. Use this for all request
//                            handling.
//   withSystem(db, fn)       Runs fn as the table-owning login role, which
//                            bypasses row-level security. Only for work that has
//                            no company yet: signup, session lookup, accepting
//                            an invitation. Keep these call sites few and small.
//
// `db` is any object with query(sql, params) -> { rows } and
// transaction(fn(tx)). PGlite (tests) has that shape natively; production will
// wrap a Postgres client the same way once hosting is set up.

import { PERMISSIONS, permissionsFor } from '../permissions.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES = new Set(['owner', 'office', 'pm', 'crew', 'guest']);

/**
 * @param {object} db
 * @param {{ companyId: string, userId: string, role: string, permissions?: string[], jobScope?: 'all'|'assigned' }} ctx
 *   Must come from the server's own membership lookup, never from the request.
 *   permissions is the person's effective list (role defaults plus grants);
 *   when omitted, the role defaults are used. jobScope 'assigned' limits the
 *   person to jobs they are assigned to (0012); it defaults to 'all'.
 * @param {(tx: object) => Promise<any>} fn
 */
export async function withTenant(db, ctx, fn) {
  // Validate before touching the database: these values decide what the
  // request may see, so a malformed context must fail closed.
  if (!UUID.test(ctx?.companyId ?? '') || !UUID.test(ctx?.userId ?? '') || !ROLES.has(ctx?.role)) {
    throw new Error('withTenant: invalid tenant context');
  }
  const permissions = ctx.permissions ?? permissionsFor(ctx.role);
  if (!Array.isArray(permissions) || permissions.some((p) => !PERMISSIONS.includes(p))) {
    throw new Error('withTenant: invalid tenant context');
  }
  const jobScope = ctx.jobScope ?? 'all';
  if (jobScope !== 'all' && jobScope !== 'assigned') throw new Error('withTenant: invalid tenant context');
  return db.transaction(async (tx) => {
    // set_config(..., true) scopes the values to this transaction, so a pooled
    // connection can never carry one company's context into the next request.
    // The last set_config drops to the restricted role for the rest of the
    // transaction, exactly as SET LOCAL ROLE groundup_app does; from here on
    // row-level security applies. One statement instead of two saves a trip to
    // the database on every request (owner, 2026-12-16: "why is the app slow").
    await tx.query(
      "SELECT set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.role', $3, true), set_config('app.permissions', $4, true), set_config('app.job_scope', $5, true), set_config('role', 'groundup_app', true)",
      [ctx.companyId, ctx.userId, ctx.role, permissions.join(','), jobScope],
    );
    return fn(tx);
  });
}

/** Runs fn in a transaction with no company restriction. See file header. */
export async function withSystem(db, fn) {
  return db.transaction(fn);
}
