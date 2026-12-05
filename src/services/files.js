// src/services/files.js
// Folders of files on a job (plans, permits, site photos, bids, contracts,
// other) and on a client (W-9, lien notices, other). Serves
// /api/projects/:id/files, /api/clients/:id/files and /api/files/:id in
// src/app.js; shown on the Files cards in public/app.js.
// Reads/writes: files, audit_log; bytes go to object storage
// (src/services/storage.js). Schema and access rules: db/migrations/0026_files.sql.
//
// Business rules:
//   * Who sees which folder is decided by row-level security (see 0026):
//     plans, permits and site photos follow the job; bids, contracts and a
//     client's files are money; crew can add but never remove. This file
//     only checks ahead so the answers are clear instead of a bare refusal.
//   * PDF, photos (JPEG, PNG), Excel, Word and CSV, up to 25 MB. The type comes
//     from the file's first bytes (src/services/attachments.js, sniff).
//   * Files are added and removed, never edited.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { sniff } from './attachments.js';
import { fileKey } from './storage.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const JOB_FOLDERS = ['plans', 'permits', 'photos', 'bids', 'contracts', 'other'];
export const CLIENT_FOLDERS = ['w9', 'lien', 'other'];

const COLUMNS = `f.id, f.project_id AS "projectId", f.client_id AS "clientId", f.folder, f.file_name AS "fileName", f.mime, f.size_bytes AS "sizeBytes",
  to_char(f.created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "addedOn",
  (SELECT COALESCE(NULLIF(u.full_name, ''), u.email) FROM users u WHERE u.id = f.uploaded_by) AS "addedBy"`;

const invalid = (message) => new HttpError(400, 'invalid_file', message);
const notFound = () => new HttpError(404, 'file_not_found', 'This file no longer exists.');

/** What this person may do with a job folder, by the same rules as 0026. */
function mayAdd(ctx, owner, folder) {
  const can = (p) => ctx.permissions.includes(p);
  if (owner === 'client') return can('financials.edit');
  if (['plans', 'permits', 'photos'].includes(folder)) return can('projects.view');
  return folder === 'other' ? can('projects.edit') : can('financials.edit');
}

/** A job's files that this person may see. */
export async function listJobFiles(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  return (await tx.query(`SELECT ${COLUMNS} FROM files f WHERE f.project_id = $1 ORDER BY f.created_at DESC`, [projectId])).rows;
}

/** A client's own files, plus how many files each of its jobs has in each folder. */
export async function listClientFiles(tx, clientId) {
  if ((await tx.query('SELECT 1 FROM clients WHERE id = $1', [clientId])).rows.length === 0) throw new HttpError(404, 'client_not_found');
  const files = (await tx.query(`SELECT ${COLUMNS} FROM files f WHERE f.client_id = $1 ORDER BY f.created_at DESC`, [clientId])).rows;
  const jobs = (await tx.query(
    `SELECT p.id AS "projectId", p.name, f.folder, count(*)::int AS n
       FROM files f JOIN projects p ON p.id = f.project_id
      WHERE p.client_id = $1 GROUP BY p.id, p.name, f.folder ORDER BY p.name`,
    [clientId],
  )).rows;
  return { files, jobs };
}

/**
 * Stores one file in a folder of a job or a client.
 * @param owner { kind: 'job'|'client', id }
 * @param input { folder, fileName, bytes: Uint8Array }
 * @param store where the bytes go (src/services/storage.js)
 */
export async function addFile(tx, ctx, owner, input, store) {
  const folders = owner.kind === 'client' ? CLIENT_FOLDERS : JOB_FOLDERS;
  if (!folders.includes(input.folder)) throw invalid('Choose a folder.');
  if (!mayAdd(ctx, owner.kind, input.folder)) throw new HttpError(403, 'forbidden', 'Your role does not allow adding to this folder.');
  // The job or client must be one this person can see (row-level security).
  const table = owner.kind === 'client' ? 'clients' : 'projects';
  const found = (await tx.query(`SELECT name FROM ${table} WHERE id = $1`, [owner.id])).rows[0];
  if (!found) throw new HttpError(404, owner.kind === 'client' ? 'client_not_found' : 'project_not_found');

  const fileName = typeof input.fileName === 'string' ? input.fileName.trim().slice(0, 200) : '';
  if (!fileName) throw invalid('The file needs a name.');
  const bytes = input.bytes;
  if (!(bytes instanceof Uint8Array) || bytes.length < 1) throw invalid('Choose a file to add.');
  if (bytes.length > MAX_FILE_BYTES) throw invalid('Files can be up to 25 MB.');
  const mime = sniff(bytes, fileName, { documents: true });
  if (!mime) throw invalid('Add a PDF, a photo (JPEG or PNG), an Excel, Word or CSV file.');

  // Bytes first, under a key made from checked ids; removed again if the row fails.
  const id = crypto.randomUUID();
  const key = fileKey(ctx.companyId, owner.kind === 'client' ? `clients/${owner.id}` : owner.id, id);
  await store.put(key, bytes, mime);
  try {
    await tx.query(
      `INSERT INTO files (id, company_id, ${owner.kind === 'client' ? 'client_id' : 'project_id'}, folder, file_name, mime, size_bytes, storage_key, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, ctx.companyId, owner.id, input.folder, fileName, mime, bytes.length, key, ctx.userId],
    );
  } catch (err) {
    await store.delete(key).catch(() => {});
    throw err;
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'file.added', target: `${found.name}: ${fileName}`.slice(0, 200) });
  return (await tx.query(`SELECT ${COLUMNS} FROM files f WHERE f.id = $1`, [id])).rows[0];
}

/** The file itself, for someone the database lets see it. */
export async function getFile(tx, id, store) {
  const row = (await tx.query('SELECT file_name, mime, storage_key FROM files WHERE id = $1', [id])).rows[0];
  if (!row) throw notFound();
  const bytes = await store.get(row.storage_key);
  if (!bytes) throw notFound();
  return { fileName: row.file_name, mime: row.mime, bytes };
}

/** @returns the storage key to remove once the change is saved */
export async function deleteFile(tx, ctx, id) {
  // Not found covers "not yours to remove" too: row-level security hides the row from the delete.
  const { rows } = await tx.query('DELETE FROM files WHERE id = $1 RETURNING file_name, storage_key', [id]);
  if (rows.length === 0) throw notFound();
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'file.removed', target: rows[0].file_name });
  return rows[0].storage_key;
}
