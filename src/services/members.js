// src/services/members.js
// People in a company: listing, changing role, disabling, and invitations.
// Serves /api/members and /api/invitations in src/app.js.
// Reads/writes: memberships, users, invitations, audit_log.
//
// An invitation to the company's own people needs a mobile number as well as an e-mail (0057): the link can go
// by text, the first sign-in code is texted to that number (src/auth/routes.js, invitationMobile below), and the
// number becomes the new member's Team profile mobile when they accept. Outside collaborators may leave it empty.
//
// Who may do what: every member can see the member list; only owners change
// roles, titles, permission grants and job scope, disable people or invite. The API checks this first (permissions.js)
// and row-level security enforces it again in the database.
//
// Outside collaborators (role 'guest') are invited to one job and put on it
// when they accept; they see only their jobs and never the member list
// (db/migrations/0023_outside_collaborators.sql).

import { withSystem } from '../db/tenant.js';
import { HttpError, isUniqueViolation } from '../errors.js';
import { ROLES, normalizeGrants } from '../permissions.js';
import { recordAudit } from './audit.js';
import { upsertUser } from './companies.js';
import { e164 } from './sms.js';

// Long enough to forward to a crew member and have them act on it over a
// weekend, short enough that a forgotten link stops working.
export const INVITATION_DAYS = 7;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Which jobs a crew member sees: every job, or only the ones they are put on.
// The company chooses when adding the person and can change it later. It
// applies to crew only; everyone else runs jobs and has to see them all.
const JOB_SCOPES = ['all', 'assigned'];

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function listMembers(tx) {
  const { rows } = await tx.query(
    `SELECT m.id, m.role, m.status, m.title, m.granted_permissions AS grants, m.job_scope AS "jobScope", m.mobile, m.sms_ok AS "smsOk", u.id AS "userId", u.full_name AS "fullName", u.email
       FROM memberships m JOIN users u ON u.id = m.user_id
      ORDER BY u.full_name, u.email`,
  );
  return rows;
}

/**
 * The jobs one member is on the crew of (project_assignments), for their page on Team. Read with the asker's own
 * access: row-level security keeps it to this company, and the route needs members.manage.
 */
export async function memberJobs(tx, membershipId) {
  const member = (await tx.query('SELECT user_id FROM memberships WHERE id = $1', [membershipId])).rows[0];
  if (!member) throw new HttpError(404, 'member_not_found');
  return (await tx.query('SELECT project_id AS "projectId" FROM project_assignments WHERE user_id = $1', [member.user_id])).rows.map((r) => r.projectId);
}

/**
 * Changes a member's role, status, job title and/or permission grants.
 * `grants` replaces the whole list (see GRANTABLE in src/permissions.js).
 * Business rule: a company must always keep at least one active owner, or
 * nobody could manage members, billing or connections again.
 */
export async function updateMember(tx, ctx, membershipId, { role, status, title, grants, jobScope, mobile, smsOk }) {
  if (jobScope !== undefined && !JOB_SCOPES.includes(jobScope)) throw new HttpError(400, 'invalid_job_scope');
  if (role !== undefined && !ROLES.includes(role)) throw new HttpError(400, 'invalid_role');
  if (status !== undefined && !['active', 'disabled'].includes(status)) throw new HttpError(400, 'invalid_status');
  if (title !== undefined && (typeof title !== 'string' || title.trim().length > 60)) throw new HttpError(400, 'invalid_title');
  const cleanGrants = grants === undefined ? null : normalizeGrants(grants);
  if (grants !== undefined && cleanGrants === null) throw new HttpError(400, 'invalid_grants');
  // Text alerts (0041): the member's mobile number and whether they take texts.
  if (mobile !== undefined && (typeof mobile !== 'string' || mobile.trim().length > 40)) throw new HttpError(400, 'invalid_mobile', 'Enter a mobile number.');
  if (smsOk !== undefined && typeof smsOk !== 'boolean') throw new HttpError(400, 'invalid_member', 'Text alerts must be on or off.');
  const texting = mobile !== undefined || smsOk !== undefined;
  if (role === undefined && status === undefined && title === undefined && grants === undefined && jobScope === undefined && !texting) {
    throw new HttpError(400, 'nothing_to_change');
  }
  if (texting) {
    const changed = await tx.query('UPDATE memberships SET mobile = COALESCE($2, mobile), sms_ok = COALESCE($3, sms_ok) WHERE id = $1 RETURNING id', [membershipId, mobile === undefined ? null : mobile.trim(), smsOk ?? null]);
    if (changed.rows.length === 0) throw new HttpError(404, 'member_not_found');
  }

  // Lock the owner rows so two owners demoting each other at the same moment
  // cannot both pass the "one owner left" check below.
  await tx.query("SELECT id FROM memberships WHERE role = 'owner' AND status = 'active' FOR UPDATE");

  const { rows } = await tx.query(
    `UPDATE memberships SET role = COALESCE($2::member_role, role), status = COALESCE($3, status),
            title = COALESCE($4, title), granted_permissions = COALESCE($5::text[], granted_permissions),
            job_scope = COALESCE($6, job_scope)
      WHERE id = $1 RETURNING id, user_id AS "userId", role, status, title, granted_permissions AS grants, job_scope AS "jobScope"`,
    [membershipId, role ?? null, status ?? null, title === undefined ? null : title.trim(), cleanGrants, jobScope ?? null],
  );
  if (rows.length === 0) throw new HttpError(404, 'member_not_found');

  const owners = (await tx.query("SELECT count(*)::int AS n FROM memberships WHERE role = 'owner' AND status = 'active'")).rows[0].n;
  if (owners === 0) throw new HttpError(409, 'last_owner', 'A company must keep at least one active owner.');
  // An outsider cannot hold extra permissions: someone turned into a guest
  // loses their grants, and granting to a guest is refused.
  if (rows[0].role === 'guest' && rows[0].grants.length > 0) {
    if (grants !== undefined && cleanGrants.length > 0) throw new HttpError(400, 'guest_grants', 'An outside collaborator cannot be given extra permissions.');
    await tx.query("UPDATE memberships SET granted_permissions = '{}' WHERE id = $1", [membershipId]);
    rows[0].grants = [];
  }

  await recordAudit(tx, {
    companyId: ctx.companyId,
    actorUserId: ctx.userId,
    action: 'member.updated',
    target: rows[0].userId,
    detail: { role: rows[0].role, status: rows[0].status, title: rows[0].title, grants: rows[0].grants, jobScope: rows[0].jobScope },
  });
  return rows[0];
}

/**
 * Creates an invitation and returns the one-time token. The token is shown to
 * the caller once and only its hash is stored.
 */
export async function createInvitation(tx, ctx, { email, role, jobScope = 'all', projectId = null, mobile = '' }) {
  if (!JOB_SCOPES.includes(jobScope)) throw new HttpError(400, 'invalid_job_scope');
  const cleanEmail = String(email ?? '').trim().toLowerCase();
  if (!EMAIL.test(cleanEmail) || cleanEmail.length > 254) throw new HttpError(400, 'invalid_email');
  if (!ROLES.includes(role)) throw new HttpError(400, 'invalid_role');
  // Stored dialable (+15035550100) so the invitation text and sign-in codes can use it as it is.
  const typed = String(mobile ?? '').trim();
  const cleanMobile = typed ? e164(typed) : '';
  if (cleanMobile === null) throw new HttpError(400, 'invalid_mobile', 'Enter a mobile number with its area code.');
  if (!cleanMobile && role !== 'guest') throw new HttpError(400, 'mobile_required', 'Enter their mobile number.');
  // Invitations are e-mails sent in Metivo's name to any address, so a company gets 30 a day: plenty for a real
  // team, too few for anyone who signs up to send unwanted mail through us.
  if ((await tx.query("SELECT count(*)::int AS n FROM invitations WHERE created_at > now() - interval '24 hours'")).rows[0].n >= 30) throw new HttpError(429, 'too_many_invitations', 'That is the most invitations for one day. Send the rest tomorrow.');
  // An outside collaborator is always invited to a job: without one they
  // would join and see nothing.
  const jobId = role === 'guest' ? projectId : null;
  if (role === 'guest') {
    const found = typeof jobId === 'string' && /^[0-9a-f-]{36}$/i.test(jobId) && (await tx.query('SELECT 1 FROM projects WHERE id = $1', [jobId])).rows.length > 0;
    if (!found) throw new HttpError(400, 'job_required', 'Choose the job to invite them to.');
  }

  // One pending invitation per address: inviting someone again replaces the earlier one, whose link stops working.
  await tx.query('DELETE FROM invitations WHERE lower(email) = $1 AND accepted_at IS NULL', [cleanEmail]);
  const token = newToken();
  const { rows } = await tx.query(
    `INSERT INTO invitations (company_id, email, role, token_hash, invited_by, expires_at, job_scope, project_id, mobile)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6), $7, $8, $9)
     RETURNING id, email, role, expires_at AS "expiresAt", job_scope AS "jobScope", project_id AS "projectId", mobile`,
    [ctx.companyId, cleanEmail, role, await sha256Hex(token), ctx.userId, INVITATION_DAYS, role === 'guest' ? 'assigned' : role === 'crew' ? jobScope : 'all', jobId, cleanMobile],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'invitation.created', target: cleanEmail, detail: { role } });
  return { ...rows[0], token };
}

export async function listInvitations(tx) {
  const { rows } = await tx.query(
    `SELECT id, email, mobile, role, job_scope AS "jobScope", expires_at AS "expiresAt", created_at AS "createdAt",
            (SELECT p.name FROM projects p WHERE p.id = invitations.project_id) AS "jobName"
       FROM invitations WHERE accepted_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
  );
  return rows;
}

/**
 * Sends a pending invitation again. Only a scrambled copy of a link is kept,
 * so the invitation gets a new link (the old one stops working) and a fresh
 * 7 days. @returns {{ id, email, role, token }} token: for the e-mail only
 */
export async function resendInvitation(tx, ctx, invitationId) {
  // The table allows adding and removing invitations but not changing one (0001), so the
  // pending invitation is replaced by a new one with the same role and jobs.
  const old = (await tx.query('DELETE FROM invitations WHERE id = $1 AND accepted_at IS NULL RETURNING email, role, job_scope, project_id, mobile', [invitationId])).rows[0];
  if (!old) throw new HttpError(404, 'invitation_not_found');
  const token = newToken();
  const { rows } = await tx.query(
    `INSERT INTO invitations (company_id, email, role, token_hash, invited_by, expires_at, job_scope, project_id, mobile)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6), $7, $8, $9) RETURNING id, email, role, mobile`,
    [ctx.companyId, old.email, old.role, await sha256Hex(token), ctx.userId, INVITATION_DAYS, old.job_scope, old.project_id, old.mobile],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'invitation.resent', target: rows[0].email });
  return { ...rows[0], token };
}

export async function revokeInvitation(tx, ctx, invitationId) {
  const { rows } = await tx.query('DELETE FROM invitations WHERE id = $1 AND accepted_at IS NULL RETURNING email', [invitationId]);
  if (rows.length === 0) throw new HttpError(404, 'invitation_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'invitation.revoked', target: rows[0].email });
}

/**
 * Accepts an invitation for the signed-in person. Runs with withSystem because
 * the person is not yet a member of the company.
 *
 * Security: the signed-in email must match the invited email, so a forwarded or
 * leaked link cannot be used by a different account. One generic error covers
 * unknown, expired, used and mismatched tokens so the response does not reveal
 * which invitations exist.
 */
export async function acceptInvitation(db, session, token) {
  const invalid = new HttpError(400, 'invitation_invalid', 'This invitation is not valid for your account or has expired.');
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw invalid;
  const tokenHash = await sha256Hex(token);

  return withSystem(db, async (tx) => {
    const inv = (
      await tx.query(
        `SELECT id, company_id, email, role, job_scope, project_id, mobile FROM invitations
          WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now() FOR UPDATE`,
        [tokenHash],
      )
    ).rows[0];
    if (!inv || inv.email !== session.email.trim().toLowerCase()) throw invalid;

    const user = await upsertUser(tx, session);
    try {
      // The invited mobile becomes their Team profile number. Texting alerts stays off (sms_ok) until they or the
      // owner turn it on: being invited is not agreeing to job texts.
      await tx.query('INSERT INTO memberships (company_id, user_id, role, job_scope, mobile) VALUES ($1, $2, $3, $4, $5)', [inv.company_id, user.id, inv.role, inv.job_scope, inv.mobile ?? '']);
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, 'already_member', 'You are already a member of this company.');
      throw err;
    }
    // A guest lands on the job they were invited to.
    if (inv.project_id) {
      await tx.query('INSERT INTO project_assignments (company_id, project_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [inv.company_id, inv.project_id, user.id]);
    }
    await tx.query('UPDATE invitations SET accepted_at = now() WHERE id = $1', [inv.id]);
    await recordAudit(tx, { companyId: inv.company_id, actorUserId: user.id, action: 'invitation.accepted', target: inv.email, detail: { role: inv.role } });
    return { companyId: inv.company_id, role: inv.role };
  });
}

/**
 * The mobile number on a pending invitation for this e-mail, for the very first sign-in, before the person is a
 * member and has a Team profile number (src/auth/routes.js). Runs with withSystem because they belong to no company
 * yet. Security: the e-mail must be one the sign-in service has confirmed (the caller checks email_verified), the
 * same rule acceptInvitation relies on, so nobody can have a code sent to an invited number by claiming its e-mail.
 * The newest live invitation wins. @returns {Promise<string|null>} +15035550100, or null
 */
export async function invitationMobile(db, email) {
  const clean = String(email ?? '').trim().toLowerCase();
  if (!clean) return null;
  const row = await withSystem(db, async (tx) => (await tx.query(
    `SELECT mobile FROM invitations WHERE lower(email) = $1 AND accepted_at IS NULL AND expires_at > now() AND mobile <> ''
      ORDER BY created_at DESC LIMIT 1`,
    [clean],
  )).rows[0]);
  return row ? e164(row.mobile) : null;
}
