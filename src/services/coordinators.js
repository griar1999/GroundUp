// src/services/coordinators.js
// Project coordinators: people who coordinate a job between the company, the
// client and other vendors without working for the client (for example a
// franchise head office's coordinator on a franchisee's store). One
// coordinator usually has many jobs.
// Serves /api/coordinators in src/app.js and the Coordinators screens, the
// job form's Coordinator box and the Job tab in public/app.js;
// linkJobCoordinator is called by src/services/projects.js when a job is saved.
// Reads/writes: coordinators, projects.coordinator_id, audit_log. Reads: projects.
// Schema and access rules: db/migrations/0039_coordinators.sql.
//
// Access: people who run jobs (projects.edit), enforced by the routes and by
// row-level security. No money is stored or shown here.

import { HttpError, isUniqueViolation } from '../errors.js';
import { recordAudit } from './audit.js';

const COLUMNS = 'id, name, organization, phone, email, notes';
// Screen field -> longest length (the database repeats the limits). The names are also the column names.
const FIELDS = { name: 120, organization: 120, phone: 40, email: 200, notes: 2000 };
const LABELS = { name: 'The name', organization: 'The organization', phone: 'The phone', email: 'The email', notes: 'The notes' };

const invalid = (message) => new HttpError(400, 'invalid_coordinator', message);
const notFound = () => new HttpError(404, 'coordinator_not_found');
const taken = (err) => (isUniqueViolation(err) ? new HttpError(409, 'coordinator_exists', 'There is already a coordinator with that name.') : err);

/** Turns the screen's fields into column values; only fields that were sent. */
function clean(input) {
  const out = {};
  for (const [field, max] of Object.entries(FIELDS)) {
    if (input[field] === undefined) continue;
    const value = typeof input[field] === 'string' ? input[field].trim() : '';
    if (value.length > max) throw invalid(`${LABELS[field]} can be up to ${max} characters.`);
    out[field] = value;
  }
  if ('name' in out && !out.name) throw invalid('Enter the coordinator’s name.');
  return out;
}

/** Every coordinator with how many open jobs they are on, by name. */
export async function listCoordinators(tx) {
  const { rows } = await tx.query(
    `SELECT k.id, k.name, k.organization, k.phone, k.email,
            (SELECT count(*)::int FROM projects p WHERE p.coordinator_id = k.id AND p.archived_at IS NULL) AS jobs
       FROM coordinators k ORDER BY lower(k.name)`,
  );
  return rows;
}

/** One coordinator and the jobs they are on: open jobs first, then newest first. */
export async function getCoordinator(tx, id) {
  const coordinator = (await tx.query(`SELECT ${COLUMNS} FROM coordinators WHERE id = $1`, [id])).rows[0];
  if (!coordinator) throw notFound();
  const jobs = (await tx.query(
    `SELECT p.id, p.name, p.city, p.state, p.archived_at IS NOT NULL AS archived,
            (SELECT s.label FROM status_options s WHERE s.id = p.phase_id) AS phase
       FROM projects p WHERE p.coordinator_id = $1 ORDER BY p.archived_at IS NOT NULL, p.created_at DESC`,
    [id],
  )).rows;
  return { ...coordinator, jobs };
}

export async function createCoordinator(tx, ctx, input) {
  const values = clean(input);
  if (!values.name) throw invalid('Enter the coordinator’s name.');
  const columns = ['company_id', ...Object.keys(values)];
  try {
    // Column names come from FIELDS above, never from the request.
    const { rows } = await tx.query(
      `INSERT INTO coordinators (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      [ctx.companyId, ...Object.values(values)],
    );
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'coordinator.created', target: values.name });
    return getCoordinator(tx, rows[0].id);
  } catch (err) {
    throw taken(err);
  }
}

export async function updateCoordinator(tx, ctx, id, input) {
  const values = clean(input);
  const keys = Object.keys(values);
  if (keys.length > 0) {
    try {
      const { rows } = await tx.query(`UPDATE coordinators SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING name`, [id, ...Object.values(values)]);
      if (rows.length === 0) throw notFound();
      await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'coordinator.updated', target: rows[0].name });
    } catch (err) {
      throw taken(err);
    }
  }
  return getCoordinator(tx, id);
}

/** Removing a coordinator takes them off their jobs (the foreign key clears the link); the jobs stay. */
export async function deleteCoordinator(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM coordinators WHERE id = $1 RETURNING name', [id]);
  if (rows.length === 0) throw notFound();
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'coordinator.deleted', target: rows[0].name });
}

/**
 * Puts the coordinator with this name on a job, creating the record the first
 * time a name is used. An empty name takes the coordinator off the job.
 */
export async function linkJobCoordinator(tx, ctx, projectId, name) {
  const wanted = typeof name === 'string' ? name.trim() : '';
  if (wanted.length > FIELDS.name) throw invalid(`The name can be up to ${FIELDS.name} characters.`);
  let id = null;
  if (wanted) {
    id = (await tx.query('SELECT id FROM coordinators WHERE lower(btrim(name)) = lower($1)', [wanted])).rows[0]?.id
      ?? (await tx.query('INSERT INTO coordinators (company_id, name) VALUES ($1, $2) RETURNING id', [ctx.companyId, wanted])).rows[0].id;
  }
  await tx.query('UPDATE projects SET coordinator_id = $2 WHERE id = $1', [projectId, id]);
}
