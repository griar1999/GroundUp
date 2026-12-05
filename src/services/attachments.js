// src/services/attachments.js
// Files clipped to one line: a schedule step, a payment or a cost on a job,
// or a check in the check register (which may have no job).
// Shown as the paper clip beside each line on the job page (public/app.js).
// Serves /api/projects/:id/attachments and /api/attachments/:id in src/app.js.
// Reads/writes: attachments (0013, 0014, 0017), audit_log; looks up project_tasks,
// project_payments and project_costs to find the line.
//
// Business rules:
//   * A file is as visible as its line: step files follow the job (and a
//     crew member's job scope); payment and cost files are money and need
//     financials.view / financials.edit. Row-level security enforces this;
//     this file only turns "nothing matched" into clear answers.
//   * PDF, JPEG, PNG, Excel (.xlsx, .xls) and CSV only, up to 5 MB. The type
//     is decided from the file's first bytes (and, for spreadsheets, its
//     name as well), not from what the browser says, so a renamed file
//     cannot be served as something it is not.
//   * PDFs and pictures open in the browser. Spreadsheets and CSV are always
//     downloaded (INLINE_TYPES below), so their contents never run or render
//     inside the Metivo site.
//   * Files are added and removed, never edited.
//   * The bytes are kept in object storage (src/services/storage.js); this
//     table holds the rest. Files from before 0025 may still carry their
//     bytes in file_base64, so reading handles both.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { fileKey } from './storage.js';

const MAX_BYTES = 5 * 1024 * 1024;
// Which table each kind of line lives in, and the attachments column pointing at it.
const OWNERS = {
  task: { table: 'project_tasks', column: 'task_id', label: 'title' },
  payment: { table: 'project_payments', column: 'payment_id', label: 'title' },
  cost: { table: 'project_costs', column: 'cost_id', label: 'description' },
  check: { table: 'checks', column: 'check_id', label: 'payee' },
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIST_COLUMNS = 'id, task_id AS "taskId", payment_id AS "paymentId", cost_id AS "costId", check_id AS "checkId", file_name AS "fileName", mime, size_bytes AS "sizeBytes"';

const invalid = (message) => new HttpError(400, 'invalid_attachment', message);
const notFound = () => new HttpError(404, 'attachment_not_found', 'This file no longer exists.');

function bytesOf(base64) {
  let binary;
  try {
    binary = atob(base64);
  } catch {
    throw invalid('The file could not be read. Try attaching it again.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLS = 'application/vnd.ms-excel';
// Types safe to show in the browser; everything else is sent as a download.
export const INLINE_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];

/**
 * The file's real type from its first bytes, or null if it is not one we keep.
 * Word documents count only where asked for (job and client folders, 0034);
 * attachments on steps, payments, costs and checks do not keep them.
 */
export function sniff(bytes, fileName, { documents = false } = {}) {
  const starts = (...sig) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x25, 0x50, 0x44, 0x46)) return 'application/pdf';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  // Spreadsheets share their first bytes with other files (.xlsx is a zip,
  // .xls an old Office container), so the name must agree as well.
  const ext = fileName.toLowerCase().split('.').pop();
  if (ext === 'xlsx' && starts(0x50, 0x4b, 0x03, 0x04)) return XLSX;
  if (ext === 'xls' && starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return XLS;
  if (documents && ext === 'docx' && starts(0x50, 0x4b, 0x03, 0x04)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (documents && ext === 'doc' && starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return 'application/msword';
  // CSV is plain text with no marker: accept it only if it reads as text
  // (no zero bytes, which every binary format above contains).
  if (ext === 'csv' && !bytes.includes(0)) return 'text/csv';
  return null;
}

/** Every file on a job that this person may see, without the file contents. */
export async function listAttachments(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  const { rows } = await tx.query(
    `SELECT ${LIST_COLUMNS} FROM attachments WHERE project_id = $1 ORDER BY created_at`,
    [projectId],
  );
  return rows;
}

/** Every file clipped to a check, for the Checks screen (money: row-level security requires financials.view). */
export async function listCheckAttachments(tx) {
  return (await tx.query(`SELECT ${LIST_COLUMNS} FROM attachments WHERE check_id IS NOT NULL ORDER BY created_at`)).rows;
}

/**
 * Clips a file to a step, payment or cost of this job, or to a check.
 * @param projectId the job; null only for ownerKind 'check', whose job (if any) is read from the check
 * @param input { ownerKind: 'task'|'payment'|'cost'|'check', ownerId, fileName, fileBase64 }
 * @param files where the bytes go (src/services/storage.js)
 */
export async function addAttachment(tx, ctx, projectId, input, files) {
  const owner = OWNERS[input.ownerKind];
  if (!owner || (input.ownerKind === 'check') !== (projectId === null) || typeof input.ownerId !== 'string' || !UUID.test(input.ownerId)) {
    throw invalid('Choose the line to attach the file to.');
  }
  // The line must be one this person can see (and, for a job's lines, on this
  // job). Row-level security hides other companies' lines and, for money
  // lines, everyone without financials.view.
  const line = projectId === null
    ? (await tx.query('SELECT payee AS label, project_id FROM checks WHERE id = $1', [input.ownerId])).rows[0]
    : (await tx.query(`SELECT ${owner.label} AS label, project_id FROM ${owner.table} WHERE id = $1 AND project_id = $2`, [input.ownerId, projectId])).rows[0];
  if (!line) throw new HttpError(404, 'line_not_found', 'That line no longer exists.');

  const fileName = typeof input.fileName === 'string' ? input.fileName.trim().slice(0, 200) : '';
  if (!fileName) throw invalid('The file needs a name.');
  if (typeof input.fileBase64 !== 'string' || input.fileBase64.length === 0) throw invalid('Choose a file to attach.');
  // Four base64 characters hold three bytes: refuse oversize before decoding.
  if (input.fileBase64.length > Math.ceil(MAX_BYTES / 3) * 4) throw invalid('Files can be up to 5 MB.');
  const bytes = bytesOf(input.fileBase64);
  if (bytes.length < 1 || bytes.length > MAX_BYTES) throw invalid('Files can be up to 5 MB.');
  const mime = sniff(bytes, fileName);
  if (!mime) throw invalid('Attach a PDF, a photo (JPEG or PNG), an Excel file or a CSV file.');

  // The bytes are stored first, under a key made from checked ids. If the
  // row then fails to save, the stray object is removed again.
  const id = crypto.randomUUID();
  const key = fileKey(ctx.companyId, line.project_id, id);
  await files.put(key, bytes, mime);
  let rows;
  try {
    ({ rows } = await tx.query(
      `INSERT INTO attachments (id, company_id, project_id, ${owner.column}, file_name, mime, size_bytes, storage_key, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${LIST_COLUMNS}`,
      [id, ctx.companyId, line.project_id, input.ownerId, fileName, mime, bytes.length, key, ctx.userId],
    ));
  } catch (err) {
    await files.delete(key).catch(() => {});
    throw err;
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'attachment.added', target: `${line.label}: ${fileName}` });
  return rows[0];
}

/** The file itself, for someone who may see its line. */
export async function getAttachmentFile(tx, id, files) {
  // The database decides whether this person may have the file; only then
  // are its bytes fetched from storage.
  const row = (await tx.query('SELECT file_name, mime, file_base64, storage_key FROM attachments WHERE id = $1', [id])).rows[0];
  if (!row) throw notFound();
  const bytes = row.storage_key ? await files.get(row.storage_key) : bytesOf(row.file_base64);
  if (!bytes) throw notFound();
  return { fileName: row.file_name, mime: row.mime, bytes };
}

/** @returns the storage key to remove once the change is saved, or null */
export async function deleteAttachment(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM attachments WHERE id = $1 RETURNING file_name, storage_key', [id]);
  // Not found covers "not yours to remove" too: row-level security hides the row.
  if (rows.length === 0) throw notFound();
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'attachment.removed', target: rows[0].file_name });
  return rows[0].storage_key;
}
