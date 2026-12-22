// src/services/members.js
// People in a company: listing, changing role, disabling, and invitations.
// Serves /api/members and /api/invitations in src/app.js.
// Reads/writes: memberships, users, invitations, audit_log.
//
// An invitation to the company's own people needs a mobile number as well as an e-mail (0057): the link can go
// by text, the first sign-in code is texted to that number when the person signs up from that invitation's link
// (src/auth/routes.js signInMobile), and the
// number becomes the new member's Team profile mobile when they accept. Outside collaborators may leave it empty.
//
// Who may do what: every member can see the member list; only owners change
// roles, titles, permission grants and job scope, disable people or invite, rename people and remove them
// (owner, 2026-12-22: "Need to be able to edit, delete the team members"). The API checks this first (permissions.js)
// and row-level security enforces it again in the database.
//
// Outside collaborators (role 'guest') are invited to one job and put on it
// when they accept; they see only their jobs and never the member list
// (db/migrations/0023_outside_collaborators.sql).

import { withSystem, withTenant } from '../db/tenant.js';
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
    `SELECT m.id, m.role, m.status, m.title, m.granted_permissions AS grants, m.job_scope AS "jobScope", m.mobile, m.sms_ok AS "smsOk", u.id AS "userId", u.full_name AS "fullName", u.email,
            u.signin_mobile <> '' AS "phoneConfirmed"
       FROM memberships m JOIN users u ON u.id = m.user_id
      ORDER BY u.full_name, u.email`,
  );
  return rows;
}

/**
 * Pay for the Team table (migration 0076), added to listMembers' rows for money people only: row-level security
 * returns nothing to others, and the field is left off rather than shown empty. pay: { amountCents, per } or null.
 */
export async function withPay(tx, ctx, rows) {
  // Office managers see pay too (owner, 2026-12-22), on Team only; changing it still needs financials.edit. 0080 lets
  // row-level security return it to them.
  if (!(ctx.permissions ?? []).includes('financials.view') && ctx.role !== 'office') return rows;
  const pay = new Map((await tx.query('SELECT membership_id AS id, amount_cents::float8 AS "amountCents", per, hours_per_day::float8 AS "hoursPerDay" FROM member_pay')).rows.map((r) => [r.id, { amountCents: r.amountCents, per: r.per, hoursPerDay: r.hoursPerDay }]));
  return rows.map((r) => ({ ...r, pay: pay.get(r.id) ?? null }));
}

const PAY_PER = ['hour', 'day', 'week', 'month', 'year'];
/** Sets or clears (amountCents null) a member's pay. Money editors only (route and row-level security). */
export async function setMemberPay(tx, ctx, membershipId, { amountCents, per = 'hour', hoursPerDay = null } = {}) {
  if (!(await tx.query('SELECT 1 FROM memberships WHERE id = $1', [membershipId])).rows.length) throw new HttpError(404, 'member_not_found');
  if (amountCents === null || amountCents === undefined || amountCents === '') {
    await tx.query('DELETE FROM member_pay WHERE membership_id = $1', [membershipId]);
    return { pay: null };
  }
  if (!Number.isInteger(amountCents) || amountCents < 0 || amountCents > 100000000000) throw new HttpError(400, 'invalid_pay', 'Enter the pay in dollars.');
  if (!PAY_PER.includes(per)) throw new HttpError(400, 'invalid_pay', 'Choose per hour, day, week, month or year.');
  // Hours in a day (0079): kept only for pay per day.
  const hours = per === 'day' && hoursPerDay !== null && hoursPerDay !== undefined && hoursPerDay !== '' ? Number(hoursPerDay) : null;
  if (hours !== null && !(Number.isFinite(hours) && hours >= 0.5 && hours <= 24)) throw new HttpError(400, 'invalid_hours', 'Hours in a day must be between 0.5 and 24.');
  await tx.query(
    `INSERT INTO member_pay (membership_id, company_id, amount_cents, per, hours_per_day) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (membership_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents, per = EXCLUDED.per, hours_per_day = EXCLUDED.hours_per_day, updated_at = now()`,
    [membershipId, ctx.companyId, amountCents, per, hours],
  );
  // The fact of a change, not the amount: the activity log is read by more people than money is.
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'member.pay_changed', target: membershipId, detail: {} });
  return { pay: { amountCents, per, hoursPerDay: hours } };
}

/**
 * Date of birth and home address (0079), added to listMembers' rows for people who manage the team only; row-level
 * security returns nothing to anyone else. profile: { birthDate, addressLine, city, region, postalCode }.
 */
export async function withProfile(tx, ctx, rows) {
  if (!(ctx.permissions ?? []).includes('members.manage')) return rows;
  const found = new Map((await tx.query(
    `SELECT membership_id AS id, to_char(birth_date, 'YYYY-MM-DD') AS "birthDate", address_line AS "addressLine", city, region, postal_code AS "postalCode" FROM member_profiles`,
  )).rows.map(({ id, ...p }) => [id, p]));
  const empty = { birthDate: null, addressLine: '', city: '', region: '', postalCode: '' };
  return rows.map((r) => ({ ...r, profile: found.get(r.id) ?? empty }));
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Saves a member's date of birth and address. People who manage the team only (route and row-level security). */
export async function setMemberProfile(tx, ctx, membershipId, { birthDate = null, addressLine = '', city = '', region = '', postalCode = '' } = {}) {
  if (!(await tx.query('SELECT 1 FROM memberships WHERE id = $1', [membershipId])).rows.length) throw new HttpError(404, 'member_not_found');
  const birth = birthDate ? String(birthDate) : null;
  // A real calendar day, not in the future and not before 1900 (a typo check, not an age rule).
  if (birth && (!DAY.test(birth) || new Date(`${birth}T00:00:00Z`).toISOString().slice(0, 10) !== birth || birth < '1900-01-01' || birth > new Date().toISOString().slice(0, 10))) {
    throw new HttpError(400, 'invalid_birth_date', 'Enter a real date of birth.');
  }
  const text = (v, max) => { const t = String(v ?? '').trim(); if (t.length > max) throw new HttpError(400, 'invalid_address', 'That address is too long.'); return t; };
  const values = [text(addressLine, 200), text(city, 100), text(region, 50), text(postalCode, 20)];
  await tx.query(
    `INSERT INTO member_profiles (membership_id, company_id, birth_date, address_line, city, region, postal_code) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (membership_id) DO UPDATE SET birth_date = EXCLUDED.birth_date, address_line = EXCLUDED.address_line, city = EXCLUDED.city,
       region = EXCLUDED.region, postal_code = EXCLUDED.postal_code, updated_at = now()`,
    [membershipId, ctx.companyId, birth, ...values],
  );
  // The fact of a change only: the details are private.
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'member.profile_changed', target: membershipId, detail: {} });
  return { profile: { birthDate: birth, addressLine: values[0], city: values[1], region: values[2], postalCode: values[3] } };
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
 * Changes a member's name. The name lives on the person (users.full_name), which every screen reads, and a person
 * can belong to more than one company, so an owner may rename only someone who is in this company alone; anyone may
 * rename themselves. RLS lets a person update only their own users row, so the change is made with the system role
 * after these checks.
 */
export async function renameMember(db, ctx, membershipId, name) {
  const clean = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  if (!clean || clean.length > 80) throw new HttpError(400, 'invalid_name', 'Enter a name of up to 80 characters.');
  // Three steps one after the other (never one inside another: each holds a connection): find the member in this
  // company, check and change the name with the system role, then record it in this company's log.
  const row = (await withTenant(db, ctx, (tx) => tx.query('SELECT user_id FROM memberships WHERE id = $1', [membershipId]))).rows[0];
  if (!row) throw new HttpError(404, 'member_not_found');
  await withSystem(db, async (sys) => {
    if (row.user_id !== ctx.userId) {
      const elsewhere = (await sys.query('SELECT 1 FROM memberships WHERE user_id = $1 AND company_id <> $2 LIMIT 1', [row.user_id, ctx.companyId])).rows.length > 0;
      if (elsewhere) throw new HttpError(409, 'name_elsewhere', 'This person is also in another company, so only they can change their name.');
    }
    await sys.query('UPDATE users SET full_name = $2 WHERE id = $1', [row.user_id, clean]);
  });
  await withTenant(db, ctx, (tx) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'member.renamed', target: row.user_id, detail: { name: clean } }));
  return { renamed: true };
}

/**
 * Takes someone out of the company. Their work stays (jobs, notes, payments and the audit log keep their name);
 * their job assignments and pay go with the membership (cascades in 0012, 0051, 0076). Nobody removes themselves,
 * and the last active owner cannot be removed. Returns the person's user id, for the caller to drop their mail.
 */
export async function removeMember(tx, ctx, membershipId) {
  await tx.query("SELECT id FROM memberships WHERE role = 'owner' AND status = 'active' FOR UPDATE");
  const row = (await tx.query('SELECT user_id, role, status FROM memberships WHERE id = $1', [membershipId])).rows[0];
  if (!row) throw new HttpError(404, 'member_not_found');
  if (row.user_id === ctx.userId) throw new HttpError(409, 'remove_self', 'You cannot remove yourself.');
  if (row.role === 'owner' && row.status === 'active') {
    const owners = (await tx.query("SELECT count(*)::int AS n FROM memberships WHERE role = 'owner' AND status = 'active'")).rows[0].n;
    if (owners <= 1) throw new HttpError(409, 'last_owner', 'A company must keep at least one active owner.');
  }
  await tx.query('DELETE FROM memberships WHERE id = $1', [membershipId]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'member.removed', target: row.user_id, detail: { role: row.role } });
  return row.user_id;
}

// Invitations are e-mails (and texts) sent in Tectura's name to any address and number, so a company gets 30 a day,
// new and re-sent together: plenty for a real team, too few for anyone to send unwanted mail or run up text charges
// through us (security review, 2026-12-10: re-sending was not counted). Counted from the audit log, because a resend
// replaces the invitation row; inviting needs members.manage, which only owners have, as does reading the log.
const INVITATIONS_PER_DAY = 30;
async function underDailyLimit(tx) {
  const sent = (await tx.query("SELECT count(*)::int AS n FROM audit_log WHERE action IN ('invitation.created', 'invitation.resent') AND created_at > now() - interval '24 hours'")).rows[0].n;
  if (sent >= INVITATIONS_PER_DAY) throw new HttpError(429, 'too_many_invitations', 'That is the most invitations for one day. Send the rest tomorrow.');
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
  await underDailyLimit(tx);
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
  await underDailyLimit(tx);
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
/**
 * The live invitations for the signed-in person's own e-mail, for the "Almost there" screen (owner, 2026-12-11:
 * someone who signed in without opening the invitation link was left with no way to join). The e-mail is one the
 * sign-in service has confirmed (src/auth/routes.js refuses unverified addresses), which is what the invitation
 * link proves too, so listing and accepting by it gives no one anything the link would not.
 */
export async function invitationsForMe(db, session) {
  const email = String(session?.email ?? '').trim().toLowerCase();
  if (!email) return [];
  return withSystem(db, async (tx) => (await tx.query(
    `SELECT i.id, c.name AS "companyName", i.role FROM invitations i JOIN companies c ON c.id = i.company_id
      WHERE i.email = $1 AND i.accepted_at IS NULL AND i.expires_at > now() ORDER BY i.created_at DESC`,
    [email],
  )).rows);
}

/** Accepts an invitation by its link's token, or (from the "Almost there" screen) by its id for the person's own e-mail. */
export async function acceptInvitation(db, session, token, invitationId = null) {
  const invalid = new HttpError(400, 'invitation_invalid', 'This invitation is not valid for your account or has expired.');
  const byId = typeof invitationId === 'string' && /^[0-9a-f-]{36}$/i.test(invitationId);
  if (!byId && (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token))) throw invalid;
  const tokenHash = byId ? null : await sha256Hex(token);

  return withSystem(db, async (tx) => {
    const inv = (
      await tx.query(
        `SELECT id, company_id, email, role, job_scope, project_id, mobile FROM invitations
          WHERE ${byId ? 'id = $1' : 'token_hash = $1'} AND accepted_at IS NULL AND expires_at > now() FOR UPDATE`,
        [byId ? invitationId : tokenHash],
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
