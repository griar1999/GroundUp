// src/services/companies.js
// Company signup and "who is this person, and which companies are they in".
// Serves POST /api/signup and the request middleware in src/app.js.
// Reads/writes: users, companies, memberships, status_options, templates, audit_log, company_invites (0058).
//
// signUpCompany and loadIdentity run with withSystem (no company restriction)
// because they happen before a company context exists. They take the identity
// from the verified login session only, never from request input.
// getCompany and updateCompany serve the Settings screen (/api/company) and
// run inside the company's own transaction like every other request.

import { STARTER_LABELS } from './files.js';
import { seedPrices } from './price-book.js';
import { claimCompanyInvite } from './company-invites.js';
import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { DEFAULT_STATUS_OPTIONS, STARTER_TEMPLATES } from './defaults.js';
import { recordAudit } from './audit.js';
import { enabledModules } from '../modules.js';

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

// Optional company details: [API field, longest text allowed], in the column
// order of the INSERT in signUpCompany. Keep the lengths in step with the
// CHECK constraints in db/migrations/0005_company_profile.sql.
const PROFILE_FIELDS = [
  ['phone', 30],
  ['addressLine', 120],
  ['city', 80],
  ['region', 40],
  ['postalCode', 12],
  ['licenseNumber', 40],
  ['trade', 60],
];

/**
 * Cleans the optional company details from the set-up screen. Missing fields
 * become empty text; anything that is not text, or is too long, is refused
 * rather than silently cut, so the person sees what needs fixing.
 * @returns {string[]} values in PROFILE_FIELDS order
 */
function cleanProfile(input) {
  return PROFILE_FIELDS.map(([key, max]) => {
    const raw = input?.[key];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      throw new HttpError(400, 'invalid_company_details', 'Company details must be text.');
    }
    const value = (raw ?? '').trim();
    if (value.length > max) {
      throw new HttpError(400, 'invalid_company_details', 'One of the company details is too long. Shorten it and try again.');
    }
    return value;
  });
}

/**
 * Creates a company with the signed-in person as its first owner and copies in
 * the starter board labels. Only the name is required; the other details
 * (phone, address, license number, trade) are optional.
 */
// fromInvite: the person may make a company only because the platform admin invited them to start one
// (src/services/company-invites.js). The invitation is used up in this same transaction, so a second company is
// refused, and such a company starts with an empty price book: the starter prices are this business's own past
// bid prices and are not handed to someone outside it.
export async function signUpCompany(db, session, { companyName, fromInvite = false, ...details }) {
  const name = String(companyName ?? '').trim();
  if (name.length < 1 || name.length > 120) {
    throw new HttpError(400, 'invalid_company_name', 'Company name must be 1 to 120 characters.');
  }
  const profile = cleanProfile(details);
  return withSystem(db, async (tx) => {
    const user = await upsertUser(tx, session);
    const company = (
      await tx.query(
        // New companies start on the plan marked as the starting plan (0018).
        `INSERT INTO companies (name, phone, address_line, city, region, postal_code, license_number, trade, plan_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT id FROM plans WHERE is_default)) RETURNING id, name`,
        [name, ...profile],
      )
    ).rows[0];
    if (fromInvite && !(await claimCompanyInvite(tx, session.email, company.id))) {
      throw new HttpError(403, 'signup_closed', "Ask your company's owner to invite you.");
    }
    // An invited owner's first sign-in code went to the mobile on their invitation; it becomes their profile number.
    const invitedMobile = fromInvite ? (await tx.query('SELECT mobile FROM company_invites WHERE company_id = $1', [company.id])).rows[0]?.mobile ?? '' : '';
    await tx.query("INSERT INTO memberships (company_id, user_id, role, mobile) VALUES ($1, $2, 'owner', $3)", [company.id, user.id, invitedMobile]);
    // Whoever starts the company is its admin account (0080).
    await tx.query('UPDATE companies SET admin_user_id = $2 WHERE id = $1', [company.id, user.id]);
    let order = 0;
    for (const opt of DEFAULT_STATUS_OPTIONS) {
      await tx.query(
        'INSERT INTO status_options (company_id, kind, label, color, sort_order, is_closed) VALUES ($1, $2, $3, $4, $5, $6)',
        [company.id, opt.kind, opt.label, opt.color, order++, opt.isClosed ?? false],
      );
    }
    // The starting file labels (src/services/files.js), in the order shown.
    for (const [i, [label, color, access, folder]] of STARTER_LABELS.entries()) {
      await tx.query('INSERT INTO file_labels (company_id, name, color, access, legacy_folder, sort_order) VALUES ($1, $2, $3, $4, $5, $6)', [company.id, label, color, access, folder, i]);
    }
    // The starting price book (src/services/price-book.js): the recurring prices of past UPS Elite Bids.
    if (!fromInvite) await seedPrices(tx, company.id);
    for (const t of STARTER_TEMPLATES) {
      await tx.query(
        'INSERT INTO templates (company_id, kind, name, doc_kind, slot, subject, body, is_starter) VALUES ($1, $2, $3, $4, $5, $6, $7, true)',
        [company.id, t.kind, t.name, t.docKind, t.slot, t.subject, t.body],
      );
    }
    await recordAudit(tx, { companyId: company.id, actorUserId: user.id, action: 'company.created', target: company.name });
    return { company, user, role: 'owner' };
  });
}

/**
 * Looks up the signed-in person and their active memberships.
 * @returns {Promise<{ user: object|null, memberships: Array<{companyId, companyName, role, title, grants, jobScope, plan, modules}> }>}
 *   user is null for someone who has logged in but not yet signed up a company
 *   or accepted an invitation.
 */
export async function loadIdentity(db, session) {
  return withSystem(db, async (tx) => {
    const user = (await tx.query('SELECT id, email, full_name, is_platform_admin AS "isPlatformAdmin" FROM users WHERE auth_subject = $1', [session.subject])).rows[0];
    if (!user) return { user: null, memberships: [] };
    const { rows } = await tx.query(
      `SELECT m.company_id AS "companyId", c.name AS "companyName", m.role, m.title, m.granted_permissions AS grants,
              -- The company's address on one line ("5060 Sample Ave, Suite 320, Bakersfield, CA 93309"), for the
              -- {{Company address}} field of document templates. It is printed on what the company sends out anyway.
              concat_ws(', ', NULLIF(c.address_line, ''), NULLIF(c.city, ''), NULLIF(concat_ws(' ', NULLIF(c.region, ''), NULLIF(c.postal_code, '')), '')) AS "companyAddress",
              -- Only crew can be limited to their own jobs; anyone who runs
              -- jobs has to see them all, whatever an old setting says.
              -- An outside collaborator is always limited to the jobs they are put on.
              CASE WHEN m.role = 'guest' THEN 'assigned' WHEN m.role = 'crew' THEN m.job_scope ELSE 'all' END AS "jobScope",
              p.name AS plan, p.modules AS "planModules", c.modules_off AS "modulesOff",
              -- The company's admin account (0080): the one person who sees Team's "Sees" column.
              COALESCE(c.admin_user_id = m.user_id, false) AS "companyAdmin"
         FROM memberships m JOIN companies c ON c.id = m.company_id JOIN plans p ON p.id = c.plan_id
        WHERE m.user_id = $1 AND m.status = 'active'
        ORDER BY c.name`,
      [user.id],
    );
    // modules: what the company can use right now (plan less owner switches).
    return { user, memberships: rows.map(({ planModules, modulesOff, ...m }) => ({ ...m, modules: enabledModules(planModules, modulesOff) })) };
  });
}

// "logoVersion" is 0 until a logo is uploaded; it rises with each upload so the picture's address changes.
const COMPANY_COLUMNS = `id, name, phone, address_line AS "addressLine", city, region,
  postal_code AS "postalCode", license_number AS "licenseNumber", trade,
  CASE WHEN logo_mime IS NULL THEN 0 ELSE logo_version END AS "logoVersion"`;

// --- The company's logo (0044) -------------------------------------------------
// Shown on the invoice page the client opens. The bytes live in file storage;
// the database only records the kind of picture.
export const MAX_LOGO_BYTES = 1024 * 1024;
const logoKey = (companyId) => `${companyId}/company/logo`;

/** PNG or JPEG, told from the file's own first bytes (a name or a declared type can lie); anything else is null. */
export function logoMime(bytes) {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Saves the logo. Owner only, like the company's name: it goes on what clients are sent. */
export async function saveLogo(tx, files, ctx, bytes) {
  if (ctx.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only an owner can change the logo.');
  const mime = logoMime(bytes);
  if (!mime) throw new HttpError(400, 'invalid_logo', 'The logo must be a PNG or JPEG picture.');
  if (bytes.length > MAX_LOGO_BYTES) throw new HttpError(400, 'invalid_logo', 'The logo can be up to 1 MB.');
  await files.put(logoKey(ctx.companyId), bytes, mime);
  const { rows } = await tx.query(`UPDATE companies SET logo_mime = $1, logo_version = logo_version + 1 WHERE id = $2 RETURNING ${COMPANY_COLUMNS}`, [mime, ctx.companyId]);
  if (rows.length === 0) throw new HttpError(403, 'forbidden', 'Only an owner can change the logo.');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'company.logo_changed', target: mime });
  return rows[0];
}

/** Takes the logo off. Owner only. */
export async function removeLogo(tx, files, ctx) {
  if (ctx.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only an owner can change the logo.');
  const { rows } = await tx.query(`UPDATE companies SET logo_mime = NULL WHERE id = $1 RETURNING ${COMPANY_COLUMNS}`, [ctx.companyId]);
  if (rows.length === 0) throw new HttpError(403, 'forbidden', 'Only an owner can change the logo.');
  await files.delete(logoKey(ctx.companyId));
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'company.logo_removed', target: '' });
  return rows[0];
}

/**
 * The logo's bytes for a company the caller has already been allowed to see:
 * `query` runs one statement in that caller's own access (a member's
 * transaction, or the system's for a client holding an invoice link) and
 * `companyId` comes from the server, never from the browser.
 * @returns {{ bytes: Uint8Array, mime: string } | null}
 */
export async function readLogo(query, files, companyId) {
  const mime = (await query('SELECT logo_mime FROM companies WHERE id = $1', [companyId])).rows[0]?.logo_mime;
  if (!mime) return null;
  const bytes = await files.get(logoKey(companyId));
  return bytes ? { bytes, mime } : null;
}

/** The current company's details. Row-level security returns only that one row. */
export async function getCompany(tx) {
  return (await tx.query(`SELECT ${COMPANY_COLUMNS} FROM companies`)).rows[0];
}

/**
 * Changes the company's name and details. Owner only: the name appears on
 * everything the company sends out, so it is treated like membership, not like
 * an ordinary setting. Row-level security enforces the same rule.
 */
export async function updateCompany(tx, ctx, { companyName, ...details }) {
  if (ctx.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only an owner can change company details.');
  const name = String(companyName ?? '').trim();
  if (name.length < 1 || name.length > 120) {
    throw new HttpError(400, 'invalid_company_name', 'Company name must be 1 to 120 characters.');
  }
  const profile = cleanProfile(details);
  const { rows } = await tx.query(
    `UPDATE companies SET name = $1, phone = $2, address_line = $3, city = $4, region = $5,
            postal_code = $6, license_number = $7, trade = $8
      WHERE id = $9 RETURNING ${COMPANY_COLUMNS}`,
    [name, ...profile, ctx.companyId],
  );
  if (rows.length === 0) throw new HttpError(403, 'forbidden', 'Only an owner can change company details.');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'company.updated', target: name });
  return rows[0];
}
