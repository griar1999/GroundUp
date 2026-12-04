// src/services/plans.js
// Plans and modules. Serves three callers in src/app.js:
//   * /api/modules            the Modules card in a company's Settings: what
//                             the plan includes, and the owner's switches.
//   * /api/admin/companies    the GroundUp admin: every company and its plan.
//   * /api/admin/plans        the GroundUp admin: what each plan includes.
// Reads/writes: plans, companies (plan_id, modules_off), audit_log; counts
// memberships and projects for the admin's company list.
//
// The admin functions run with withSystem because they cross companies. They
// are reached only after src/app.js has confirmed users.is_platform_admin for
// the signed-in person. On purpose they return counts and names only: the
// admin never sees a client's jobs, money or documents.

import { HttpError } from '../errors.js';
import { MODULES, MODULE_KEYS, enabledModules } from '../modules.js';
import { recordAudit } from './audit.js';

const PLAN_COLUMNS = `id, name, price_cents::float8 AS "priceCents", modules, is_default AS "isDefault"`;

/** All plans, cheapest tier first. Safe for any signed-in company session. */
export async function listPlans(tx) {
  return (await tx.query(`SELECT ${PLAN_COLUMNS} FROM plans ORDER BY sort_order, name`)).rows;
}

/**
 * The Modules card: every module with whether the plan includes it, whether
 * it is on, and for a locked one the first plan that unlocks it.
 */
export async function companyModules(tx) {
  const company = (await tx.query('SELECT plan_id AS "planId", modules_off AS "modulesOff" FROM companies')).rows[0];
  const plans = await listPlans(tx);
  const plan = plans.find((p) => p.id === company.planId);
  const on = enabledModules(plan.modules, company.modulesOff);
  return {
    plan: plan.name,
    modules: MODULES.map((m) => {
      const included = plan.modules.includes(m.key);
      return {
        key: m.key,
        name: m.name,
        about: m.about,
        included,
        // What the owner chose, even if a required module is off right now.
        switchedOn: included && !company.modulesOff.includes(m.key),
        on: on.includes(m.key),
        needs: m.needs ?? null,
        unlockedBy: included ? null : (plans.find((p) => p.modules.includes(m.key))?.name ?? null),
      };
    }),
  };
}

/** Owner switches one module on or off. Only modules the plan includes. */
export async function setModule(tx, ctx, key, on) {
  // The company's plan is a billing matter, so only owners touch its switches.
  if (ctx.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only an owner can switch modules.');
  if (!MODULE_KEYS.includes(key) || typeof on !== 'boolean') throw new HttpError(400, 'invalid_module');
  const current = await companyModules(tx);
  if (!current.modules.find((m) => m.key === key).included) {
    throw new HttpError(403, 'not_in_plan', 'Your plan does not include this.');
  }
  await tx.query(
    on
      ? 'UPDATE companies SET modules_off = array_remove(modules_off, $1) WHERE id = $2'
      : 'UPDATE companies SET modules_off = array_append(array_remove(modules_off, $1), $1) WHERE id = $2',
    [key, ctx.companyId],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: on ? 'module.on' : 'module.off', target: key });
  return companyModules(tx);
}

// --- GroundUp admin (withSystem; caller already verified as platform admin) ---

/** Every company with its plan and head counts. No client data beyond that. */
export async function adminListCompanies(tx) {
  const { rows } = await tx.query(
    `SELECT c.id, c.name, c.plan_id AS "planId", c.created_at AS "createdAt",
            (SELECT count(*)::int FROM memberships m WHERE m.company_id = c.id AND m.status = 'active') AS people,
            (SELECT count(*)::int FROM projects p WHERE p.company_id = c.id) AS jobs
       FROM companies c ORDER BY c.created_at`,
  );
  return rows;
}

/** Moves a company to another plan; its modules follow at the next request. */
export async function adminSetCompanyPlan(tx, adminUserId, companyId, planId) {
  const plan = (await tx.query('SELECT id, name FROM plans WHERE id = $1', [planId])).rows[0];
  if (!plan) throw new HttpError(400, 'invalid_plan');
  const { rows } = await tx.query('UPDATE companies SET plan_id = $1 WHERE id = $2 RETURNING id', [plan.id, companyId]);
  if (rows.length === 0) throw new HttpError(404, 'company_not_found');
  // Recorded in the company's own log so its owner can see who changed it.
  await recordAudit(tx, { companyId, actorUserId: adminUserId, action: 'company.plan_changed', target: plan.name });
  return (await adminListCompanies(tx)).find((c) => c.id === companyId);
}

/** Changes a plan's name, price, modules, or makes it the starting plan. */
export async function adminUpdatePlan(tx, planId, { name, priceCents, modules, isDefault }) {
  const cleanName = String(name ?? '').trim();
  if (cleanName.length < 1 || cleanName.length > 40) throw new HttpError(400, 'invalid_plan', 'Plan name must be 1 to 40 characters.');
  const price = priceCents ?? null;
  if (price !== null && (!Number.isInteger(price) || price < 0 || price > 100000000)) throw new HttpError(400, 'invalid_plan', 'Enter the price as a number.');
  if (!Array.isArray(modules) || modules.some((k) => !MODULE_KEYS.includes(k))) throw new HttpError(400, 'invalid_plan');
  const clash = await tx.query('SELECT 1 FROM plans WHERE lower(name) = lower($1) AND id <> $2', [cleanName, planId]);
  if (clash.rows.length > 0) throw new HttpError(409, 'plan_name_taken', 'Another plan already has that name.');
  // Clear the old starting plan first: the index allows only one.
  if (isDefault === true) await tx.query('UPDATE plans SET is_default = false WHERE is_default AND id <> $1', [planId]);
  const { rows } = await tx.query(
    `UPDATE plans SET name = $1, price_cents = $2, modules = $3, is_default = is_default OR $4 WHERE id = $5 RETURNING ${PLAN_COLUMNS}`,
    [cleanName, price, MODULE_KEYS.filter((k) => modules.includes(k)), isDefault === true, planId],
  );
  if (rows.length === 0) throw new HttpError(404, 'plan_not_found');
  return rows[0];
}
