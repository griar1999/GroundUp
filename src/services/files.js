// src/services/files.js
// Files on a job, sorted by the company's own coloured labels (several per file), and files on a client in
// folders (W-9, lien notices, other). Serves /api/projects/:id/files, /api/clients/:id/files, /api/files/:id,
// /api/files/:id/labels and /api/file-labels in src/app.js; shown on the Files cards and in Settings > File
// labels in public/app.js. Reads/writes: files, file_labels, file_label_links, audit_log; bytes go to object
// storage (src/services/storage.js). Schema and access rules: db/migrations/0026_files.sql and 0052_file_labels.sql.
//
// Business rules:
//   * Who sees a job file follows its access level (job, office, money), which the server sets from the
//     file's labels: the strictest label wins. Row-level security enforces it (0052); a client's files are
//     money. Crew can add files with labels everyone on the job sees, but never remove or relabel.
//     This file only checks ahead so the answers are clear instead of a bare refusal.
//   * Deleting a label never loosens who can see a file: files keep their access level. Changing a label's
//     access applies to its files straight away (the owner asked for exactly that).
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

// Access levels from loosest to strictest; a file takes the strictest of its labels.
const ACCESS = ['job', 'office', 'money'];
const strictest = (levels) => ACCESS[Math.max(...levels.map((a) => ACCESS.indexOf(a)))] ?? 'job';
// Where a file with no old-folder label is recorded in files.folder (kept for Dropbox paths; it decides nothing).
const FOLDER_FOR = { job: 'plans', office: 'other', money: 'contracts' };
// The tag colours offered (Settings > File labels): Gmail-like, dark enough for white text in a dot.
export const LABEL_COLORS = ['#0b57d0', '#0d652d', '#8a4b00', '#a50e3c', '#5b2d90', '#004a77', '#b3261e', '#444746', '#4285f4', '#188038', '#e37400', '#d01884', '#9334e6', '#12b5cb', '#e8710a', '#5f6368'];
// Every new company starts with these (as 0052 gave the companies that already existed).
export const STARTER_LABELS = [['Plans', '#0b57d0', 'job', 'plans'], ['Permits', '#8a4b00', 'job', 'permits'], ['Site photos', '#0d652d', 'job', 'photos'], ['Bids', '#5b2d90', 'money', 'bids'], ['Contracts', '#a50e3c', 'money', 'contracts'], ['Invoices', '#004a77', 'money', null], ['Other', '#444746', 'office', 'other']];

const COLUMNS = `f.id, f.project_id AS "projectId", f.client_id AS "clientId", f.folder, f.access, f.file_name AS "fileName", f.mime, f.size_bytes AS "sizeBytes", f.dropbox_path AS "dropboxPath",
  (SELECT coalesce(array_agg(k.label_id ORDER BY l.sort_order, l.name), '{}') FROM file_label_links k JOIN file_labels l ON l.id = k.label_id WHERE k.file_id = f.id) AS "labelIds",
  to_char(f.created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "addedOn",
  (SELECT COALESCE(NULLIF(u.full_name, ''), u.email) FROM users u WHERE u.id = f.uploaded_by) AS "addedBy"`;

const invalid = (message) => new HttpError(400, 'invalid_file', message);
const notFound = () => new HttpError(404, 'file_not_found', 'This file no longer exists.');

/** Whether this person may add a file at this access level, or a client file, by the rules of 0052. */
function mayAdd(ctx, owner, access) {
  const can = (p) => ctx.permissions.includes(p);
  if (owner === 'client') return can('financials.edit');
  if (access === 'job') return can('projects.view');
  return access === 'office' ? can('projects.edit') : can('financials.edit');
}

/** The labels given (ids), checked to be this company's, in the company's order. At least one. */
async function pickLabels(tx, ids) {
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
  if (want.length === 0 || want.length > 20 || want.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) throw invalid('Choose a label.');
  const rows = (await tx.query('SELECT id, access, legacy_folder AS "legacyFolder" FROM file_labels WHERE id = ANY($1::uuid[]) ORDER BY sort_order, name', [want])).rows;
  if (rows.length !== want.length) throw invalid('That label no longer exists.');
  return rows;
}

// --- Labels (Settings > File labels) ------------------------------------------------

export async function listLabels(tx) {
  return (await tx.query('SELECT id, name, color, access, legacy_folder AS "legacyFolder", sort_order AS "sortOrder" FROM file_labels ORDER BY sort_order, name')).rows;
}

function cleanLabel(input, partial = false) {
  const out = {};
  if (!partial || input.name !== undefined) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > 40) throw invalid('Give the label a name of up to 40 letters.');
    out.name = name;
  }
  if (!partial || input.color !== undefined) {
    if (!LABEL_COLORS.includes(input.color)) throw invalid('Choose one of the colours.');
    out.color = input.color;
  }
  if (!partial || input.access !== undefined) {
    if (!ACCESS.includes(input.access ?? 'job')) throw invalid('Choose who sees files with this label.');
    out.access = input.access ?? 'job';
  }
  return out;
}

const taken = (err) => err?.code === '23505';

export async function createLabel(tx, ctx, input) {
  const label = cleanLabel(input);
  try {
    const { rows } = await tx.query(
      `INSERT INTO file_labels (company_id, name, color, access, sort_order)
       VALUES ($1, $2, $3, $4, (SELECT coalesce(max(sort_order), -1) + 1 FROM file_labels)) RETURNING id, name, color, access, sort_order AS "sortOrder"`,
      [ctx.companyId, label.name, label.color, label.access],
    );
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'file_label.created', target: label.name });
    return rows[0];
  } catch (err) {
    if (taken(err)) throw invalid('There is already a label with that name.');
    throw err;
  }
}

export async function updateLabel(tx, ctx, id, input) {
  const label = cleanLabel(input, true);
  let row;
  try {
    row = (await tx.query(
      `UPDATE file_labels SET name = coalesce($2, name), color = coalesce($3, color), access = coalesce($4, access)
        WHERE id = $1 RETURNING id, name, color, access, sort_order AS "sortOrder"`,
      [id, label.name ?? null, label.color ?? null, label.access ?? null],
    )).rows[0];
  } catch (err) {
    if (taken(err)) throw invalid('There is already a label with that name.');
    throw err;
  }
  if (!row) throw new HttpError(404, 'label_not_found', 'This label no longer exists.');
  // A new access level applies to the label's files at once: each takes the strictest of its labels again.
  if (label.access) {
    await tx.query(
      `UPDATE files f SET access = s.access FROM (
         SELECT k.file_id, CASE max(CASE l.access WHEN 'money' THEN 2 WHEN 'office' THEN 1 ELSE 0 END) WHEN 2 THEN 'money' WHEN 1 THEN 'office' ELSE 'job' END AS access
           FROM file_label_links k JOIN file_labels l ON l.id = k.label_id
          WHERE k.file_id IN (SELECT file_id FROM file_label_links WHERE label_id = $1) GROUP BY k.file_id) s
        WHERE f.id = s.file_id AND f.access IS DISTINCT FROM s.access`,
      [id],
    );
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'file_label.updated', target: row.name });
  return row;
}

/** Removes a label from the list and from every file. Files keep who can see them (see the header). */
export async function deleteLabel(tx, ctx, id) {
  const row = (await tx.query('DELETE FROM file_labels WHERE id = $1 RETURNING name', [id])).rows[0];
  if (!row) throw new HttpError(404, 'label_not_found', 'This label no longer exists.');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'file_label.deleted', target: row.name });
}

/** Gives a job file exactly these labels (one or more) and the access level they add up to. */
export async function setFileLabels(tx, ctx, fileId, labelIds) {
  const file = (await tx.query('SELECT id, project_id AS "projectId", access, file_name AS "fileName" FROM files WHERE id = $1', [fileId])).rows[0];
  if (!file || !file.projectId) throw notFound();
  const labels = await pickLabels(tx, labelIds);
  const access = strictest(labels.map((l) => l.access));
  const can = (p) => ctx.permissions.includes(p);
  if (!can('projects.edit') || ((file.access === 'money' || access === 'money') && !can('financials.edit'))) {
    throw new HttpError(403, 'forbidden', 'Your role does not allow changing this file\u2019s labels.');
  }
  const folder = labels.find((l) => l.legacyFolder)?.legacyFolder ?? FOLDER_FOR[access];
  await tx.query('UPDATE files SET access = $2, folder = $3 WHERE id = $1', [fileId, access, folder]);
  await tx.query('DELETE FROM file_label_links WHERE file_id = $1 AND NOT (label_id = ANY($2::uuid[]))', [fileId, labels.map((l) => l.id)]);
  for (const l of labels) await tx.query('INSERT INTO file_label_links (company_id, file_id, label_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [ctx.companyId, fileId, l.id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'file.relabelled', target: file.fileName });
  return (await tx.query(`SELECT ${COLUMNS} FROM files f WHERE f.id = $1`, [fileId])).rows[0];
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
 * @param input { folder, fileName, bytes: Uint8Array, labelIds?, mailRef? }
 * @param store where the bytes go (src/services/storage.js)
 */
export async function addFile(tx, ctx, owner, input, store) {
  // A job file comes with its labels (input.labelIds), or with an old folder name, which means that folder's label.
  let labels = [];
  let access = null;
  let folder = input.folder;
  if (owner.kind === 'job') {
    if (Array.isArray(input.labelIds) && input.labelIds.length > 0) labels = await pickLabels(tx, input.labelIds);
    else if (JOB_FOLDERS.includes(input.folder)) labels = (await tx.query('SELECT id, access, legacy_folder AS "legacyFolder" FROM file_labels WHERE legacy_folder = $1', [input.folder])).rows;
    if (labels.length === 0) throw invalid('Choose a label.');
    access = strictest(labels.map((l) => l.access));
    folder = labels.find((l) => l.legacyFolder)?.legacyFolder ?? FOLDER_FOR[access];
  } else if (!CLIENT_FOLDERS.includes(folder)) throw invalid('Choose a folder.');
  if (!mayAdd(ctx, owner.kind, access)) throw new HttpError(403, 'forbidden', 'Your role does not allow adding files with that label.');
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
      `INSERT INTO files (id, company_id, ${owner.kind === 'client' ? 'client_id' : 'project_id'}, folder, access, file_name, mime, size_bytes, storage_key, uploaded_by, mail_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      // mail_ref: the e-mail file this came from, when Mail saved it (src/services/mailbox.js); once per company (0071).
      [id, ctx.companyId, owner.id, folder, access, fileName, mime, bytes.length, key, ctx.userId, input.mailRef ? String(input.mailRef).slice(0, 600) : null],
    );
    for (const l of labels) await tx.query('INSERT INTO file_label_links (company_id, file_id, label_id) VALUES ($1, $2, $3)', [ctx.companyId, id, l.id]);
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

// --- Photo previews (owner, 2026-12-12) -----------------------------------------------
// A photo's small preview (about 400 px, WebP where the browser can make one, else JPEG; 20-40 KB) is kept next to the
// photo under "<storage key>.thumb", so the Files grid loads previews instead of whole photos. The browser makes it:
// at upload, or the first time an older photo is shown. No table changes: the key follows the photo's own.
export const MAX_THUMB_BYTES = 300 * 1024;
const thumbType = (bytes) => (bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
  : String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP' ? 'image/webp' : null);

/** The preview of a photo the caller may see, or not found when it has none yet. */
export async function getThumb(tx, id, store) {
  const row = (await tx.query("SELECT storage_key FROM files WHERE id = $1 AND mime LIKE 'image/%'", [id])).rows[0];
  if (!row) throw notFound();
  const bytes = await store.get(`${row.storage_key}.thumb`);
  if (!bytes) throw notFound();
  return { mime: thumbType(bytes) ?? 'image/jpeg', bytes };
}

/**
 * Keeps a preview for a photo the caller may see. Only a JPEG or WebP picture of up to 300 KB is taken, and only when
 * the photo has none yet: the first preview stays, so nobody can swap another one in later.
 */
export async function putThumb(tx, id, store, bytes) {
  const row = (await tx.query("SELECT storage_key FROM files WHERE id = $1 AND mime LIKE 'image/%'", [id])).rows[0];
  if (!row) throw notFound();
  if (bytes.length === 0 || bytes.length > MAX_THUMB_BYTES || !thumbType(bytes)) throw new HttpError(400, 'invalid_file', 'A preview must be a JPEG or WebP picture of up to 300 KB.');
  if (await store.get(`${row.storage_key}.thumb`)) return { kept: true };
  await store.put(`${row.storage_key}.thumb`, bytes, thumbType(bytes));
  return { kept: false };
}

/** @returns the storage key to remove once the change is saved */
export async function deleteFile(tx, ctx, id) {
  // Not found covers "not yours to remove" too: row-level security hides the row from the delete.
  const { rows } = await tx.query('DELETE FROM files WHERE id = $1 RETURNING file_name, storage_key', [id]);
  if (rows.length === 0) throw notFound();
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'file.removed', target: rows[0].file_name });
  return rows[0].storage_key;
}
