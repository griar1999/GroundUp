// src/services/jobfiles.js
// A job's Files tab, its folder tools (owner, 2026-12-22, after approving the mockup):
//   * Locked folders: a sub-folder of the job's linked Dropbox folder can be locked; then only the owner and office
//     roles see it and its files. Crew, foremen, PMs and guests do not.
//   * Send: tick files (from any folders) and e-mail them as attachments from the sender's own Gmail, one message per
//     person, up to 10 people, the same way as Settings → Internal documents (src/services/internaldocs.js).
//   * Move to folder: put ticked files in a folder of the job's Dropbox folder (moved there in Dropbox when Dropbox
//     already has them, else a copy is saved there), so files added in Tectura can be filed like the rest.
// Serves /api/projects/:id/folder-locks, /api/projects/:id/files/send, /api/projects/:id/files/move and
// /api/recipients in src/app.js; the screen is jobFilesCard in public/app.js.
// Reads/writes: job_folder_locks and files.locked (0082), files.dropbox_path/dropbox_id (0069), audit_log; reads
// projects.dropbox_folder. Dropbox through src/services/dropbox.js (openDropbox), Gmail through src/services/mail.js.
//
// Rules:
//   * "Owner and office" is a role check, not a permission: a PM has every job permission, and the owner wanted PMs
//     kept out of locked folders. Row-level security checks the same roles again (0082).
//   * files.locked is written only here, as the system, from the job's locks and each file's Dropbox path (relock), so
//     a lock covers files that come in later and nothing the browser sends can unlock a file.
//   * Dropbox listings and imports refuse locked folders to other roles too (dropbox.js browse/importFiles use
//     hiddenPath), so a PM cannot reach a locked folder through the job's Dropbox page either.

import { withSystem, withTenant } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { openDropbox } from './dropbox.js';
import { addressesOf, MAX_BYTES } from './internaldocs.js';
import { mailbox, safeHtml } from './mail.js';
import { signature as mailSignature } from './mailbox.js';

export const MAX_SEND_FILES = 20;
const LOCK_ROLES = ['owner', 'office'];
export const seesLocked = (ctx) => LOCK_ROLES.includes(ctx.role);

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const base64 = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};
const idList = (ids, most) => {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
  if (list.length === 0 || list.length > most) throw new HttpError(400, 'invalid_files', `Choose between 1 and ${most} files.`);
  if (!list.every((id) => /^[0-9a-f-]{36}$/i.test(id))) throw new HttpError(400, 'invalid_files', 'Those files are not there any more.');
  return list;
};

/** "Contract & Bid/", "/permits/inspections" -> "contract & bid", "permits/inspections"; '' for the top. */
export function folderKey(folder) {
  const parts = String(folder ?? '').split('/').map((p) => p.trim()).filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..') || parts.join('/').length > 500) throw new HttpError(400, 'invalid_folder', 'That is not a folder of this job.');
  return parts.join('/');
}

/**
 * Sets files.locked for a job's files (every job of the company without projectId) from its locks: a file is locked
 * when its Dropbox path is inside a locked folder of its job's linked folder. Run as the system.
 */
export async function relock(sys, companyId, projectId = null) {
  await sys.query(
    `UPDATE files f SET locked = EXISTS (
        SELECT 1 FROM job_folder_locks l JOIN projects p ON p.id = l.project_id
         WHERE l.project_id = f.project_id AND p.dropbox_folder IS NOT NULL AND f.dropbox_path IS NOT NULL
           AND starts_with(lower(f.dropbox_path), lower(p.dropbox_folder) || '/' || l.folder || '/'))
      WHERE f.company_id = $1 AND f.project_id IS NOT NULL AND ($2::uuid IS NULL OR f.project_id = $2)`,
    [companyId, projectId],
  );
}

/**
 * A test for Dropbox paths (folders or files): true when the path is inside a locked job folder and this person may
 * not see those. Read once per request, then used for every entry of a listing.
 */
export async function lockFilter(db, ctx) {
  if (seesLocked(ctx)) return () => false;
  const { rows } = await withSystem(db, (sys) => sys.query(
    `SELECT lower(p.dropbox_folder) || '/' || l.folder AS prefix FROM job_folder_locks l JOIN projects p ON p.id = l.project_id
      WHERE l.company_id = $1 AND p.dropbox_folder IS NOT NULL`, [ctx.companyId],
  ));
  return (path) => {
    const at = String(path ?? '').toLowerCase();
    return Boolean(at) && rows.some((r) => at === r.prefix || at.startsWith(`${r.prefix}/`));
  };
}
export const hiddenPath = async (db, ctx, path) => (await lockFilter(db, ctx))(path);

/** The job's locked folders (lower-case paths inside its Dropbox folder); none for people who may not see them. */
export async function listLocks(db, ctx, projectId) {
  if (!seesLocked(ctx)) return { canLock: false, locks: [] };
  const rows = (await withTenant(db, ctx, (tx) => tx.query('SELECT folder FROM job_folder_locks WHERE project_id = $1 ORDER BY folder', [projectId]))).rows;
  return { canLock: true, locks: rows.map((r) => r.folder) };
}

/** Locks or unlocks one folder of the job, then brings files.locked up to date. Owner and office only. */
export async function setLock(db, ctx, projectId, { folder, locked }) {
  if (!seesLocked(ctx)) throw new HttpError(403, 'forbidden', 'Only owners and the office manager can lock folders.');
  const key = folderKey(folder).toLowerCase();
  if (!key) throw new HttpError(400, 'invalid_folder', 'Choose a folder to lock.');
  await withTenant(db, ctx, async (tx) => {
    const job = (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0];
    if (!job) throw new HttpError(404, 'project_not_found');
    if (locked) await tx.query('INSERT INTO job_folder_locks (company_id, project_id, folder, locked_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [ctx.companyId, projectId, key, ctx.userId]);
    else await tx.query('DELETE FROM job_folder_locks WHERE project_id = $1 AND folder = $2', [projectId, key]);
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: locked ? 'folder.locked' : 'folder.unlocked', target: `${job.name}: ${key}`.slice(0, 200) });
  });
  await withSystem(db, (sys) => relock(sys, ctx.companyId, projectId));
  return listLocks(db, ctx, projectId);
}

/**
 * E-mails ticked job files as attachments from the sender's own Gmail, one message per person. Only files this
 * person can see are found (row-level security: labels and locks). At most 20 files and 15 MB in all, as Gmail takes
 * messages up to 25 MB and attachments grow by a third when encoded.
 */
export async function sendFiles({ db, connectors, files }, ctx, projectId, { fileIds, to, note = '' }) {
  const ids = idList(fileIds, MAX_SEND_FILES);
  const addresses = addressesOf(to);
  const words = String(note ?? '').trim().slice(0, 2000);
  const { job, picked, sig } = await withTenant(db, ctx, async (tx) => ({
    job: (await tx.query('SELECT name FROM projects WHERE id = $1', [projectId])).rows[0],
    picked: (await tx.query('SELECT id, file_name, mime, size_bytes, storage_key FROM files WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY file_name', [projectId, ids])).rows,
    sig: (await mailSignature(tx)).signature,
  }));
  if (!job) throw new HttpError(404, 'project_not_found');
  if (picked.length !== ids.length) throw new HttpError(404, 'file_not_found', 'Some of those files are not there any more.');
  if (picked.reduce((n, f) => n + Number(f.size_bytes ?? 0), 0) > MAX_BYTES) throw new HttpError(400, 'too_large', 'These files are over 15 MB together, more than an e-mail can carry. Send fewer at a time.');
  const box = await mailbox({ db, connectors }, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Connect your Gmail first (Settings → Gmail): files are sent from your own mailbox.');
  const attachments = [];
  for (const f of picked) {
    const bytes = await files.get(f.storage_key);
    if (!bytes) throw new HttpError(404, 'file_not_found', `${f.file_name} could not be read.`);
    attachments.push({ name: f.file_name, mime: f.mime, base64: base64(bytes) });
  }
  const subject = `${ctx.companyName}: ${job.name}${picked.length === 1 ? ` · ${picked[0].file_name}` : ''}`;
  const intro = words || `Please find ${picked.length === 1 ? picked[0].file_name : `${picked.length} files`} for ${job.name}.`;
  const names = picked.map((f) => f.file_name);
  const text = [intro, '', `Attached: ${names.join(', ')}`].join('\n');
  const html = [`<p>${escapeHtml(intro).replace(/\n/g, '<br>')}</p>`, `<p>Attached: ${names.map(escapeHtml).join(', ')}</p>`, sig ? `<div>${safeHtml(sig)}</div>` : ''].join('');
  let sent = 0;
  for (const address of addresses) {
    try {
      await box.app.send(box.tokens, { to: [address], subject, text, html, files: attachments });
      sent += 1;
    } catch (err) {
      // The kind of failure only: never the address or the files.
      console.error(`Job files not sent: ${err?.code ?? err?.name ?? 'error'}`);
      if (sent === 0 && address === addresses[addresses.length - 1]) throw err;
    }
  }
  await withTenant(db, ctx, (tx) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'files.sent', target: job.name, detail: { files: picked.length, recipients: addresses.length, sent } }));
  return { sent, total: addresses.length };
}

/**
 * Puts ticked job files in a folder of the job's Dropbox folder ('' its top): a file Dropbox already has is moved
 * there, any other is saved there as a copy. Tectura then lists each in that folder. People who run jobs; a locked
 * folder only for owner and office.
 */
export async function moveFiles({ db, connectors, files }, ctx, projectId, { fileIds, folder }) {
  const ids = idList(fileIds, 50);
  const key = folderKey(folder);
  const { job, picked } = await withTenant(db, ctx, async (tx) => ({
    job: (await tx.query('SELECT name, dropbox_folder FROM projects WHERE id = $1', [projectId])).rows[0],
    picked: (await tx.query('SELECT id, file_name, storage_key, dropbox_id FROM files WHERE project_id = $1 AND id = ANY($2::uuid[])', [projectId, ids])).rows,
  }));
  if (!job) throw new HttpError(404, 'project_not_found');
  if (!job.dropbox_folder) throw new HttpError(409, 'dropbox_not_linked', 'Link this job to its Dropbox folder first.');
  if (picked.length !== ids.length) throw new HttpError(404, 'file_not_found', 'Some of those files are not there any more.');
  const target = key ? `${job.dropbox_folder}/${key}` : job.dropbox_folder;
  if (await hiddenPath(db, ctx, target)) throw new HttpError(403, 'forbidden', 'That folder is locked.');
  const { app, tokens } = await openDropbox(db, connectors, ctx.companyId);
  let moved = 0;
  for (const f of picked) {
    let at = null;
    if (f.dropbox_id && app.move) at = await app.move(tokens, f.dropbox_id, `${target}/${f.file_name}`).catch(() => null);
    if (!at) {
      const bytes = await files.get(f.storage_key);
      if (!bytes) continue;
      at = await app.upload(tokens, `${target}/${f.file_name}`, bytes);
    }
    await withSystem(db, (sys) => sys.query('UPDATE files SET dropbox_path = $3, dropbox_id = $4 WHERE id = $1 AND company_id = $2', [f.id, ctx.companyId, String(at.path).slice(0, 1000), at.id ? String(at.id).slice(0, 200) : null]));
    moved += 1;
  }
  await withSystem(db, (sys) => relock(sys, ctx.companyId, projectId));
  await withTenant(db, ctx, (tx) => recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'files.moved', target: `${job.name}: ${key || 'top'}`.slice(0, 200), detail: { files: moved } }));
  return { moved };
}
