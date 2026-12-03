// src/services/companies.js
// Company signup and "who is this person, and which companies are they in".
// Serves POST /api/signup and the request middleware in src/app.js.
// Reads/writes: users, companies, memberships, status_options, audit_log.
//
// Both functions run with withSystem (no company restriction) because they
// happen before a company context exists. They take the identity from the
// verified login session only, never from request input.

import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { DEFAULT_STATUS_OPTIONS } from './defaults.js';
import { recordAudit } from './audit.js';

/** Creates or refreshes our row for a signed-in person. */
export async function upsertUser(tx, session) {
  const { rows } = await tx.query(
    `INSERT INTO users (auth_subject, email, full_name) VALUES ($1, $2, $3)
     ON CONFLICT (auth_subject) DO UPDATE SET email = EXCLUDED.email
     RETURNING id, email, full_name`,
    [session.subject, session.email.trim().toLowerCase(), (session.name ?? '').trim()],
  );
  return rows[0];
}

/**
 * Creates a company with the signed-in person as its first owner and copies in
 * the starter board labels.
 */
export async function signUpCompany(db, session, { companyName }) {
  const name = String(companyName ?? '').trim();
  if (name.length < 1 || name.length > 120) {
    throw new HttpError(400, 'invalid_company_name', 'Company name must be 1 to 120 characters.');
  }
  return withSystem(db, async (tx) => {
    const user = await upsertUser(tx, session);
    const company = (await tx.query('INSERT INTO companies (name) VALUES ($1) RETURNING id, name', [name])).rows[0];
    await tx.query("INSERT INTO memberships (company_id, user_id, role) VALUES ($1, $2, 'owner')", [company.id, user.id]);
    let order = 0;
    for (const opt of DEFAULT_STATUS_OPTIONS) {
      await tx.query(
        'INSERT INTO status_options (company_id, kind, label, color, sort_order, is_closed) VALUES ($1, $2, $3, $4, $5, $6)',
        [company.id, opt.kind, opt.label, opt.color, order++, opt.isClosed ?? false],
      );
    }
    await recordAudit(tx, { companyId: company.id, actorUserId: user.id, action: 'company.created', target: company.name });
    return { company, user, role: 'owner' };
  });
}

/**
 * Looks up the signed-in person and their active memberships.
 * @returns {Promise<{ user: object|null, memberships: Array<{companyId, companyName, role, title, grants}> }>}
 *   user is null for someone who has logged in but not yet signed up a company
 *   or accepted an invitation.
 */
export async function loadIdentity(db, session) {
  return withSystem(db, async (tx) => {
    const user = (await tx.query('SELECT id, email, full_name FROM users WHERE auth_subject = $1', [session.subject])).rows[0];
    if (!user) return { user: null, memberships: [] };
    const { rows } = await tx.query(
      `SELECT m.company_id AS "companyId", c.name AS "companyName", m.role, m.title, m.granted_permissions AS grants
         FROM memberships m JOIN companies c ON c.id = m.company_id
        WHERE m.user_id = $1 AND m.status = 'active'
        ORDER BY c.name`,
      [user.id],
    );
    return { user, memberships: rows };
  });
}
