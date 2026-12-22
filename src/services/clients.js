// src/services/clients.js
// Clients: who a company does jobs for. The Clients list, one client's
// profile (details, contacts, jobs and, for people who may see money, the
// totals, invoices, payments received and documents across those jobs), and
// the link from a job to its client.
// Serves /api/clients in src/app.js and the Clients screens in public/app.js;
// linkJobClient and saveJobClientAddress are called by src/services/projects.js when a job is saved.
// Reads/writes: clients, client_contacts, projects.client_id, audit_log.
// Reads: projects, project_money, project_payments, qb_invoices,
// invoices, documents, estimates. A client can be archived (0038): hidden from
// the list and the job form, history kept. Schema and access rules: db/migrations/0024_clients.sql.
//
// Access: people who run jobs (projects.edit) see and change clients. The
// money on a profile is only asked for when the person holds financials.view,
// and row-level security on the job tables would return nothing otherwise.
// The tax ID is returned and changed only with financials access.
// Money is whole US cents. "Owes" is what has been billed and not yet paid.

import { HttpError, isUniqueViolation } from '../errors.js';
import { recordAudit } from './audit.js';

const COLUMNS = `id, name, phone, email, address_line AS "addressLine", city, region, postal_code AS "postalCode",
  billing_email AS "billingEmail", payment_terms AS "paymentTerms", notes, archived_at IS NOT NULL AS archived, mobile, sms_ok AS "smsOk"`;
const CONTACT_COLUMNS = 'id, name, title, phone, email';
// Screen field -> column and its longest length (the database repeats the limits).
const FIELDS = { phone: ['phone', 40], email: ['email', 200], addressLine: ['address_line', 200], city: ['city', 80], region: ['region', 40], postalCode: ['postal_code', 20], billingEmail: ['billing_email', 200], paymentTerms: ['payment_terms', 80], notes: ['notes', 2000] };

const invalid = (message) => new HttpError(400, 'invalid_client', message);
const notFound = () => new HttpError(404, 'client_not_found');
const seesMoney = (ctx) => ctx.permissions.includes('financials.view');

function text(value, max, what) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (clean.length > max) throw invalid(`${what} can be up to ${max} characters.`);
  return clean;
}

/** Turns the screen's fields into column values; only fields that were sent. */
function cleanClient(ctx, input) {
  const out = {};
  if (input.name !== undefined) {
    out.name = text(input.name, 120, 'The name');
    if (!out.name) throw invalid('Enter the client’s name.');
  }
  for (const [field, [column, max]] of Object.entries(FIELDS)) if (input[field] !== undefined) out[column] = text(input[field], max, 'That field');
  // Text alerts (0041): the client's mobile and whether they agreed to receive texts.
  if (input.mobile !== undefined) out.mobile = text(input.mobile, 40, 'The mobile number');
  if (input.smsOk !== undefined) {
    if (typeof input.smsOk !== 'boolean') throw invalid('Text alerts must be on or off.');
    out.sms_ok = input.smsOk;
  }
  // The tax ID is kept for 1099s and lien paperwork: money people only.
  if (input.taxId !== undefined && ctx.permissions.includes('financials.edit')) out.tax_id = text(input.taxId, 40, 'The tax ID');
  return out;
}

const taken = (err) => (isUniqueViolation(err) ? new HttpError(409, 'client_exists', 'You already have a client with that name.') : err);

/** Every client with its job count and, for people who may see money, what it owes. */
export async function listClients(tx, ctx) {
  const { rows } = await tx.query(
    `SELECT c.id, c.name, c.phone, c.email, c.archived_at IS NOT NULL AS archived,
            concat_ws(', ', NULLIF(c.address_line, ''), NULLIF(c.city, ''), NULLIF(concat_ws(' ', NULLIF(c.region, ''), NULLIF(c.postal_code, '')), '')) AS address,
            (SELECT count(*)::int FROM projects p WHERE p.client_id = c.id) AS jobs,
            (SELECT k.name FROM client_contacts k WHERE k.client_id = c.id ORDER BY k.created_at LIMIT 1) AS contact
            ${seesMoney(ctx) ? `, (SELECT COALESCE(sum(pp.amount_cents - pp.paid_cents), 0)::float8 FROM project_payments pp JOIN projects p ON p.id = pp.project_id
                 WHERE p.client_id = c.id AND pp.billed_on IS NOT NULL) AS "owesCents",
               -- The Clients table (owner, 2026-12-22): contract price = the jobs' contract amounts added up; collected =
               -- what their payment lines record as paid. Cents.
               (SELECT COALESCE(sum(m.contract_amount_cents), 0)::float8 FROM project_money m JOIN projects p ON p.id = m.project_id
                 WHERE p.client_id = c.id) AS "contractCents",
               (SELECT COALESCE(sum(pp.paid_cents), 0)::float8 FROM project_payments pp JOIN projects p ON p.id = pp.project_id
                 WHERE p.client_id = c.id) AS "collectedCents"` : ''}
       FROM clients c ORDER BY lower(c.name)`,
  );
  return rows;
}

/** One client's whole profile. The money parts are left out for people who may not see money. */
export async function getClient(tx, ctx, id) {
  const client = (await tx.query(`SELECT ${COLUMNS}${seesMoney(ctx) ? ', tax_id AS "taxId"' : ''} FROM clients WHERE id = $1`, [id])).rows[0];
  if (!client) throw notFound();
  const contacts = (await tx.query(`SELECT ${CONTACT_COLUMNS} FROM client_contacts WHERE client_id = $1 ORDER BY created_at`, [id])).rows;
  const jobs = (await tx.query(
    `SELECT p.id, p.name, p.job_number AS "jobNumber", p.archived_at IS NOT NULL AS archived,
            (SELECT s.label FROM status_options s WHERE s.id = p.phase_id) AS phase,
            (SELECT s.label FROM status_options s WHERE s.id = p.group_id) AS status,
            (SELECT count(*)::int FROM project_tasks t WHERE t.project_id = p.id) AS steps,
            (SELECT count(*)::int FROM project_tasks t WHERE t.project_id = p.id AND t.is_done) AS "stepsDone"
       FROM projects p WHERE p.client_id = $1 ORDER BY p.created_at DESC`,
    [id],
  )).rows;
  if (!seesMoney(ctx)) return { ...client, contacts, jobs, money: null };

  const one = async (sql) => (await tx.query(sql, [id])).rows;
  const contracts = await one(
    `SELECT m.project_id AS "projectId", m.contract_amount_cents::float8 AS cents FROM project_money m JOIN projects p ON p.id = m.project_id
      WHERE p.client_id = $1 AND m.contract_amount_cents IS NOT NULL`);
  const [sums] = await one(
    `SELECT COALESCE(sum(pp.amount_cents) FILTER (WHERE pp.billed_on IS NOT NULL), 0)::float8 AS "invoicedCents",
            COALESCE(sum(pp.paid_cents), 0)::float8 AS "paidCents",
            COALESCE(sum(pp.amount_cents - pp.paid_cents) FILTER (WHERE pp.billed_on IS NOT NULL), 0)::float8 AS "owesCents"
       FROM project_payments pp JOIN projects p ON p.id = pp.project_id WHERE p.client_id = $1`);
  // Every invoice of the client's jobs: one payment line's invoice, or the whole-job invoice (no payment line, 0045).
  // A whole-job invoice's figures follow src/services/invoices.js figures(): its amount is the contract amount (or the
  // payment lines added up when there is none), and paid is what the job's lines record or what QuickBooks received,
  // whichever is larger (never both added), capped at the amount. Cents throughout.
  const invoices = await one(
    `SELECT i.id, i.number, i.status, to_char(i.issued_on, 'YYYY-MM-DD') AS "issuedOn", i.project_id AS "projectId", p.name AS "jobName",
            COALESCE(pp.title, 'Whole job') AS title, x.amount AS "amountCents", LEAST(x.amount, x.paid) AS "paidCents"
       FROM invoices i JOIN projects p ON p.id = i.project_id
       LEFT JOIN project_payments pp ON pp.id = i.payment_id
       CROSS JOIN LATERAL (
         SELECT CASE WHEN i.payment_id IS NOT NULL THEN pp.amount_cents::float8
                     ELSE COALESCE((SELECT m.contract_amount_cents FROM project_money m WHERE m.project_id = i.project_id),
                                   (SELECT sum(l.amount_cents) FROM project_payments l WHERE l.project_id = i.project_id), 0)::float8 END AS amount,
                CASE WHEN i.payment_id IS NOT NULL THEN pp.paid_cents::float8
                     ELSE GREATEST((SELECT COALESCE(sum(l.paid_cents), 0) FROM project_payments l WHERE l.project_id = i.project_id),
                                   (SELECT COALESCE(sum(q.total_cents - q.balance_cents), 0) FROM qb_invoices q WHERE q.project_id = i.project_id))::float8 END AS paid
       ) x
      WHERE p.client_id = $1 ORDER BY i.number DESC`);
  const documents = await one(
    `SELECT d.id, d.kind, d.title, d.status, d.amount_cents::float8 AS "amountCents", d.project_id AS "projectId", p.name AS "jobName",
            to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "sentOn", d.signed_at AS "signedAt", d.signed_name AS "signedName"
       FROM documents d JOIN projects p ON p.id = d.project_id WHERE p.client_id = $1 ORDER BY d.created_at DESC`);
  // One estimate per job at most; its total is the sum of its lines' bid amounts.
  const estimates = await one(
    `SELECT e.id, e.project_id AS "projectId", p.name AS "jobName", e.kind, e.size_sf AS "sizeSf", to_char(e.due_date, 'YYYY-MM-DD') AS "dueDate",
            (SELECT COALESCE(sum(l.bid_cents), 0)::float8 FROM estimate_lines l WHERE l.estimate_id = e.id) AS "totalCents"
       FROM estimates e JOIN projects p ON p.id = e.project_id WHERE p.client_id = $1 ORDER BY e.updated_at DESC`);
  const byJob = new Map(contracts.map((c) => [c.projectId, c.cents]));
  return {
    ...client,
    contacts,
    jobs: jobs.map((j) => ({ ...j, contractCents: byJob.get(j.id) ?? null })),
    money: { contractCents: contracts.reduce((sum, c) => sum + c.cents, 0), ...sums },
    invoices,
    documents,
    estimates,
  };
}

export async function createClient(tx, ctx, input) {
  const clean = cleanClient(ctx, input);
  if (!clean.name) throw invalid('Enter the client’s name.');
  const columns = ['company_id', ...Object.keys(clean)];
  try {
    // Column names come from FIELDS above, never from the request.
    const { rows } = await tx.query(
      `INSERT INTO clients (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      [ctx.companyId, ...Object.values(clean)],
    );
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'client.created', target: clean.name });
    await saveMainContact(tx, ctx, rows[0].id, input.contactName);
    return getClient(tx, ctx, rows[0].id);
  } catch (err) {
    throw taken(err);
  }
}

export async function updateClient(tx, ctx, id, input) {
  const clean = cleanClient(ctx, input);
  // Archiving hides the client from the list and the job form; nothing of its history changes.
  if (input.archived !== undefined) {
    if (typeof input.archived !== 'boolean') throw invalid('Archived must be true or false.');
    const { rows } = await tx.query(`UPDATE clients SET archived_at = ${input.archived ? 'COALESCE(archived_at, now())' : 'NULL'} WHERE id = $1 RETURNING name`, [id]);
    if (rows.length === 0) throw notFound();
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: input.archived ? 'client.archived' : 'client.restored', target: rows[0].name });
  }
  const keys = Object.keys(clean);
  if (keys.length > 0) {
    try {
      const { rows } = await tx.query(`UPDATE clients SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING name`, [id, ...Object.values(clean)]);
      if (rows.length === 0) throw notFound();
      // Jobs show the client's name; keep them in step with a rename.
      if (clean.name) await tx.query('UPDATE projects SET client_name = $2 WHERE client_id = $1', [id, clean.name]);
      await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'client.updated', target: rows[0].name });
    } catch (err) {
      throw taken(err);
    }
  }
  await saveMainContact(tx, ctx, id, input.contactName);
  return getClient(tx, ctx, id);
}

/**
 * Contact name on the client form (owner, 2026-12-22: "Add the contact name here as well"): the client's first
 * contact, the one the Clients list shows and a new job's Client PM starts from. A name renames that contact, or adds
 * it when the client has none; an empty box leaves contacts alone (they are removed on the profile, not here).
 */
async function saveMainContact(tx, ctx, clientId, contactName) {
  if (contactName === undefined || contactName === null) return;
  const name = text(contactName, 120, 'The contact name');
  if (!name) return;
  const first = (await tx.query('SELECT id FROM client_contacts WHERE client_id = $1 ORDER BY created_at LIMIT 1', [clientId])).rows[0];
  if (first) await tx.query('UPDATE client_contacts SET name = $2 WHERE id = $1', [first.id, name]);
  else await tx.query('INSERT INTO client_contacts (company_id, client_id, name) VALUES ($1, $2, $3)', [ctx.companyId, clientId, name]);
}

/** Only a client with no jobs can be removed, so no job loses its history. */
export async function deleteClient(tx, ctx, id) {
  if ((await tx.query('SELECT 1 FROM projects WHERE client_id = $1 LIMIT 1', [id])).rows.length > 0) {
    throw new HttpError(409, 'client_has_jobs', 'This client has jobs, so it cannot be removed.');
  }
  const { rows } = await tx.query('DELETE FROM clients WHERE id = $1 RETURNING name', [id]);
  if (rows.length === 0) throw notFound();
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'client.deleted', target: rows[0].name });
}

function cleanContact(input) {
  const name = text(input.name, 120, 'The name');
  if (!name) throw invalid('Enter the contact’s name.');
  return [name, text(input.title, 80, 'The role'), text(input.phone, 40, 'The phone'), text(input.email, 200, 'The email')];
}

export async function addContact(tx, ctx, clientId, input) {
  if ((await tx.query('SELECT 1 FROM clients WHERE id = $1', [clientId])).rows.length === 0) throw notFound();
  const { rows } = await tx.query(
    `INSERT INTO client_contacts (company_id, client_id, name, title, phone, email) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${CONTACT_COLUMNS}`,
    [ctx.companyId, clientId, ...cleanContact(input)],
  );
  return rows[0];
}

export async function updateContact(tx, id, input) {
  const { rows } = await tx.query(`UPDATE client_contacts SET name = $2, title = $3, phone = $4, email = $5 WHERE id = $1 RETURNING ${CONTACT_COLUMNS}`, [id, ...cleanContact(input)]);
  if (rows.length === 0) throw new HttpError(404, 'contact_not_found');
  return rows[0];
}

export async function deleteContact(tx, id) {
  if ((await tx.query('DELETE FROM client_contacts WHERE id = $1 RETURNING id', [id])).rows.length === 0) throw new HttpError(404, 'contact_not_found');
}

/**
 * Points a job at the client named on it, creating the client the first time
 * a name is used (with the phone and email typed on that job). An empty name
 * unlinks the job. Called after a job is created or its client name changes.
 */
export async function linkJobClient(tx, ctx, projectId) {
  const job = (await tx.query('SELECT btrim(client_name) AS name, client_phone AS phone, client_email AS email FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!job) return;
  let clientId = null;
  if (job.name) {
    clientId = (await tx.query('SELECT id FROM clients WHERE lower(btrim(name)) = lower($1)', [job.name])).rows[0]?.id
      ?? (await tx.query('INSERT INTO clients (company_id, name, phone, email) VALUES ($1, $2, $3, $4) RETURNING id', [ctx.companyId, job.name, job.phone, job.email])).rows[0].id;
  }
  await tx.query('UPDATE projects SET client_id = $2 WHERE id = $1', [projectId, clientId]);
}

/**
 * The client's Corp/Mailing address typed on the job form (owner, 2026-12-18: New Job's Client step asks for a
 * Mailing Address, and it is the same address the client profile shows as Corp address). It is kept once, on the
 * client, never on the job: saving it from any job changes it for the client and so for all its jobs.
 * `input` is { addressLine, city, region, postalCode }; nothing happens when it is missing or the job has no client.
 */
export async function saveJobClientAddress(tx, ctx, projectId, input) {
  if (input == null) return;
  if (typeof input !== 'object') throw invalid('The mailing address must be text.');
  const clean = {};
  for (const key of ['addressLine', 'city', 'region', 'postalCode']) {
    if (input[key] === undefined) continue;
    const [column, max] = FIELDS[key];
    clean[column] = text(input[key], max, 'The mailing address');
  }
  const keys = Object.keys(clean);
  if (keys.length === 0) return;
  const { rows } = await tx.query(
    `UPDATE clients c SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} FROM projects p
      WHERE p.id = $1 AND c.id = p.client_id AND (${keys.map((k, i) => `c.${k} IS DISTINCT FROM $${i + 2}`).join(' OR ')}) RETURNING c.name`,
    [projectId, ...Object.values(clean)],
  );
  if (rows.length > 0) await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'client.updated', target: rows[0].name });
}
