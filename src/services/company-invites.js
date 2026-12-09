// src/services/company-invites.js
// One-time "start your own company" invitations, made by the platform admin on the Tectura admin screen
// (public/app.js adminScreen) through /api/admin/company-invites (src/app.js). Reads/writes company_invites (0058).
//
// Sign-up on the live site is closed (OPEN_SIGNUP unset): people join an existing company by invitation. An
// invitation here lets one named person make one new company of their own instead. It is matched on the e-mail
// the sign-in service has confirmed (src/auth/routes.js refuses unverified addresses), so the "link" is simply the
// sign-up page. src/services/companies.js signUpCompany uses the invitation up in the same transaction that makes
// the company, so it cannot make two. Its mobile number gets the first text sign-in code (src/auth/routes.js).
//
// Everything runs as the table owner (withSystem): the callers are the admin routes, which check
// users.is_platform_admin first, and sign-up / sign-in, where the person has no company yet.

import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { e164 } from './sms.js';

// Long enough for a friend to get to it over a weekend, like company invitations.
export const COMPANY_INVITE_DAYS = 7;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The admin's list: invitations still waiting, newest first. */
export async function listCompanyInvites(tx) {
  const { rows } = await tx.query(
    `SELECT id, email, mobile, created_at AS "createdAt", expires_at AS "expiresAt" FROM company_invites
      WHERE used_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
  );
  return rows;
}

/**
 * Lets `email` make one company. Inviting the same address again replaces the waiting invitation.
 * The mobile number is required: a new person has no authenticator app yet, so their first sign-in code is texted.
 */
export async function createCompanyInvite(tx, adminUserId, { email, mobile }) {
  const cleanEmail = String(email ?? '').trim().toLowerCase();
  if (!EMAIL.test(cleanEmail) || cleanEmail.length > 254) throw new HttpError(400, 'invalid_email', 'Enter their e-mail address.');
  const number = e164(mobile);
  if (!number) throw new HttpError(400, 'invalid_mobile', 'Enter their mobile number with its area code.');
  await tx.query('DELETE FROM company_invites WHERE lower(email) = $1 AND used_at IS NULL', [cleanEmail]);
  const { rows } = await tx.query(
    `INSERT INTO company_invites (email, mobile, created_by, expires_at) VALUES ($1, $2, $3, now() + make_interval(days => $4))
     RETURNING id, email, mobile, created_at AS "createdAt", expires_at AS "expiresAt"`,
    [cleanEmail, number, adminUserId, COMPANY_INVITE_DAYS],
  );
  return rows[0];
}

export async function revokeCompanyInvite(tx, id) {
  const { rows } = await tx.query('DELETE FROM company_invites WHERE id = $1 AND used_at IS NULL RETURNING id', [id]);
  if (rows.length === 0) throw new HttpError(404, 'invitation_not_found');
}

/** The waiting invitation for a confirmed e-mail, or null. Used by /api/me and the first sign-in code. */
export async function pendingCompanyInvite(db, email) {
  const clean = String(email ?? '').trim().toLowerCase();
  if (!clean) return null;
  return withSystem(db, async (tx) => (await tx.query(
    `SELECT id, mobile FROM company_invites WHERE lower(email) = $1 AND used_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [clean],
  )).rows[0] ?? null);
}

/**
 * Uses up the invitation for `email` on the company just made. Runs inside signUpCompany's transaction, so a
 * refusal here undoes the company too. @returns whether there was one to use
 */
export async function claimCompanyInvite(tx, email, companyId) {
  const { rows } = await tx.query(
    `UPDATE company_invites SET used_at = now(), company_id = $2
      WHERE id = (SELECT id FROM company_invites WHERE lower(email) = $1 AND used_at IS NULL AND expires_at > now()
                   ORDER BY created_at DESC LIMIT 1 FOR UPDATE)
      RETURNING id`,
    [String(email ?? '').trim().toLowerCase(), companyId],
  );
  return rows.length > 0;
}
