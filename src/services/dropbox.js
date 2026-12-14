// src/services/dropbox.js
// The company's Dropbox and its jobs' files, both ways:
//   * copyPending / copyAll: keeps a copy of each job's files in Dropbox, when the company has connected Dropbox and
//     switched on "Copy job files to Dropbox" (Settings > Connections > Dropbox). Called after a job file is added
//     (src/app.js) and once a day for anything still waiting (src/worker.js). A job tied to its own Dropbox folder
//     (0069 projects.dropbox_folder) gets its copies there, else under /Metivo/<job name>/.
//   * browse / importFiles: a job's Files tab picks files in Dropbox and brings them into the job (owner, 2026-12-14).
//   * linkFolder / pullFolder / pullAll: a job tied to a Dropbox folder gets what is added there (Sync now, and daily).
// Reads: connections, files, file_labels, projects, object storage. Writes: files (new job files, dropbox_path,
// dropbox_id), projects.dropbox_folder / dropbox_cursor, connections.synced_at / sync_error (0029, 0031, 0069).
//
// Business and security rules:
//   * Tectura adds files to Dropbox and reads them; it never changes or removes anything there, and removing a file
//     in Tectura leaves the Dropbox copy (and the other way round).
//   * Copies land in the job's own folder (<folder>/<label>/<file name>) or /Metivo/<job name>/<folder>/<file name>.
//     A name that is already taken gets a number added by Dropbox; nothing is overwritten.
//   * Every job folder is copied, Bids and Contracts included. Those two are
//     money inside Metivo, so who can open the Metivo folder in Dropbox is for
//     the company to decide there. Client files (W-9, lien) are not copied.
//   * A copy never gets in the way of the upload itself: failures are kept on
//     the connection (sync_error) and tried again on the next run.
//   * Runs without a signed-in person (the system), so every query names the company.

import { withSystem, withTenant } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import * as folders from './files.js';

const { MAX_FILE_BYTES } = folders;

const FOLDER_NAMES = { plans: 'Plans', permits: 'Permits', photos: 'Photos', bids: 'Bids', contracts: 'Contracts', other: 'Other' };

/** A name Dropbox accepts as one path part: no slashes or reserved marks, no trailing dot or space. */
export const pathPart = (name) => String(name).replace(/[\\/:?*"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 150) || 'Untitled';

/**
 * Copies up to `limit` waiting job files of one company. Does nothing when
 * Dropbox is not connected or the switch is off.
 * @returns {number} how many files were copied
 */
export async function copyPending({ db, connectors, files }, companyId, limit = 20) {
  const app = connectors?.app('dropbox');
  if (!app || !files) return 0;
  const sys = (fn) => withSystem(db, fn);
  const row = (await sys((tx) => tx.query(`SELECT id, token_cipher FROM connections WHERE company_id = $1 AND provider = 'dropbox' AND token_cipher IS NOT NULL AND settings->>'copyJobFiles' = 'true'`, [companyId]))).rows[0];
  if (!row) return 0;
  const waiting = (await sys((tx) => tx.query(
    `SELECT f.id, f.folder, f.file_name, f.storage_key, p.name AS job, p.dropbox_folder AS "jobFolder",
            (SELECT l.name FROM file_label_links k JOIN file_labels l ON l.id = k.label_id WHERE k.file_id = f.id ORDER BY l.sort_order LIMIT 1) AS label
       FROM files f JOIN projects p ON p.id = f.project_id
      WHERE f.company_id = $1 AND f.dropbox_path IS NULL ORDER BY f.created_at LIMIT $2`,
    [companyId, limit],
  ))).rows;
  if (waiting.length === 0) return 0;
  let copied = 0;
  try {
    // Dropbox access tokens last about four hours; the refresh token does not change.
    const tokens = await app.refresh(await connectors.open(row.token_cipher));
    for (const f of waiting) {
      const bytes = await files.get(f.storage_key);
      // Bytes gone from storage: nothing to copy, and nothing to retry forever.
      // A job tied to its own Dropbox folder gets its files there, in a sub-folder named after the file's label (the
      // company's own names, which also sort files coming the other way); other jobs keep /Metivo/<job name>/.
      const target = f.jobFolder
        ? `${f.jobFolder}/${pathPart(f.label || FOLDER_NAMES[f.folder])}/${pathPart(f.file_name)}`
        : `/Metivo/${pathPart(f.job)}/${FOLDER_NAMES[f.folder]}/${pathPart(f.file_name)}`;
      const path = bytes ? await app.upload(tokens, target, bytes) : '';
      await sys((tx) => tx.query('UPDATE files SET dropbox_path = $1 WHERE id = $2 AND company_id = $3', [path.slice(0, 1000), f.id, companyId]));
      if (bytes) copied += 1;
    }
    await sys((tx) => tx.query('UPDATE connections SET synced_at = now(), sync_error = NULL WHERE id = $1', [row.id]));
  } catch (err) {
    // The message is ours (HttpError from the connector), never Dropbox's raw answer.
    await sys((tx) => tx.query('UPDATE connections SET sync_error = $1 WHERE id = $2', [String(err?.message ?? 'Dropbox could not be reached.').slice(0, 300), row.id]));
  }
  return copied;
}

/** Every company with the switch on; one company failing does not stop the rest. @returns files copied */
export async function copyAll(deps, limit = 40) {
  const { rows } = await withSystem(deps.db, (tx) => tx.query(`SELECT company_id FROM connections WHERE provider = 'dropbox' AND token_cipher IS NOT NULL AND settings->>'copyJobFiles' = 'true'`));
  let copied = 0;
  for (const r of rows) copied += await copyPending(deps, r.company_id, limit).catch(() => 0);
  return copied;
}

/** For the Dropbox connection screen: how many job files are copied and how many wait. */
export async function copyStatus(tx) {
  return (await tx.query(
    `SELECT count(*) FILTER (WHERE f.dropbox_path IS NOT NULL)::int AS copied, count(*) FILTER (WHERE f.dropbox_path IS NULL)::int AS waiting,
            (SELECT c.sync_error FROM connections c WHERE c.provider = 'dropbox' AND c.user_id IS NULL) AS error
       FROM files f WHERE f.project_id IS NOT NULL`,
  )).rows[0];
}

// --- Bringing files in, and job folders (owner, 2026-12-14: "Bring files in, Link a job folder, Use my folder names") ---
// Browse and import run with the person's own access to the job (row-level security), then the Dropbox ids are noted
// as the system. Reading a linked folder runs as the system (the daily run and "Sync now"), naming the company.
// Rules:
//   * Nothing in Dropbox is ever changed or removed by reading; a file removed there stays in Tectura.
//   * A Dropbox file is brought in once: its id (files.dropbox_id) or its path (files.dropbox_path) marks it, and a
//     file Tectura copied to Dropbox is never brought back.
//   * Inside a job's folder, the first sub-folder names the file's label ("Plans/...", "Permits/..."), matched to the
//     company's own labels by name, else by the old folder names; anything else gets the Other label.
//   * Only what a job file may be (PDF, photo, Excel, Word, CSV; 25 MB at most) comes in; the rest is skipped and said.

/** The company's Dropbox, signed in afresh, or an error a person can act on. */
async function openDropbox(db, connectors, companyId) {
  const app = connectors?.app('dropbox');
  if (!app?.list) throw new HttpError(503, 'dropbox_off', 'Dropbox is not set up for Tectura.');
  const row = (await withSystem(db, (tx) => tx.query(`SELECT id, token_cipher, connected_by FROM connections WHERE company_id = $1 AND provider = 'dropbox' AND user_id IS NULL AND token_cipher IS NOT NULL`, [companyId]))).rows[0];
  if (!row) throw new HttpError(409, 'dropbox_not_connected', 'Connect Dropbox first, under Settings > Connections.');
  return { app, row, tokens: await app.refresh(await connectors.open(row.token_cipher)) };
}

/** Is the company's Dropbox connected, for the Files tab's Dropbox line (no Dropbox call is made). */
export async function connected({ db, connectors }, companyId) {
  if (!connectors?.app('dropbox')?.list) return false;
  return (await withSystem(db, (tx) => tx.query(`SELECT 1 FROM connections WHERE company_id = $1 AND provider = 'dropbox' AND user_id IS NULL AND token_cipher IS NOT NULL`, [companyId]))).rows.length > 0;
}

/** A folder path a person sent: '' (the top) or "/a/b", no "..", at most 1000 characters. */
function folderPath(value) {
  const path = String(value ?? '').trim().replace(/\/+$/, '');
  if (path === '' || path === '/') return '';
  if (!path.startsWith('/') || path.length > 1000 || path.split('/').some((part) => part === '..' || part === '.')) throw new HttpError(400, 'invalid_path', 'Choose a Dropbox folder.');
  return path;
}

/** Every entry of one folder (not inside sub-folders), up to 2,000. */
async function listAll(app, tokens, path) {
  let page = await app.list(tokens, path);
  const entries = [...page.entries];
  while (page.hasMore && entries.length < 2000) {
    page = await app.list(tokens, path, { cursor: page.cursor });
    entries.push(...page.entries);
  }
  return entries;
}

const KINDS = /\.(pdf|jpe?g|png|xlsx?|docx?|csv)$/i;

/** One Dropbox folder for the picker: its sub-folders, then its files, A to Z, with what can be added. */
export async function browse({ db, connectors }, ctx, path) {
  const { app, tokens } = await openDropbox(db, connectors, ctx.companyId);
  const at = folderPath(path);
  const entries = await listAll(app, tokens, at);
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  return {
    path: at,
    parent: at ? at.slice(0, at.lastIndexOf('/')) : null,
    folders: entries.filter((e) => e.tag === 'folder').sort(byName).map((e) => ({ name: e.name, path: e.path })),
    files: entries.filter((e) => e.tag === 'file').sort(byName).map((e) => ({ name: e.name, path: e.path, id: e.id, size: e.size, addable: KINDS.test(e.name) && e.size <= MAX_FILE_BYTES })),
  };
}

/** The company's label for a sub-folder name ("Plans", "permits"...), else the Other label. */
async function labelFor(tx, companyId, subfolder) {
  // The company is named: reading a linked folder runs as the system, outside row-level security.
  const labels = (await tx.query('SELECT id, name, legacy_folder AS "legacyFolder" FROM file_labels WHERE company_id = $1 ORDER BY sort_order', [companyId])).rows;
  const key = String(subfolder ?? '').trim().toLowerCase();
  const hit = labels.find((l) => l.name.trim().toLowerCase() === key)
    ?? labels.find((l) => l.legacyFolder && (l.legacyFolder === key || FOLDER_NAMES[l.legacyFolder]?.toLowerCase() === key))
    ?? labels.find((l) => l.legacyFolder === 'other') ?? labels[0];
  return hit?.id ?? null;
}

/** Notes which Dropbox file a job file is, so it is neither brought in again nor copied back. */
const markFromDropbox = (db, companyId, fileId, entry) => withSystem(db, (tx) => tx.query(
  'UPDATE files SET dropbox_id = $3, dropbox_path = $4 WHERE id = $1 AND company_id = $2', [fileId, companyId, String(entry.id ?? '').slice(0, 200) || null, String(entry.path ?? '').slice(0, 1000)],
));

/** Is this Dropbox file already a job file of the company (by id or path)? */
const alreadyIn = async (db, companyId, entry) => (await withSystem(db, (tx) => tx.query(
  'SELECT 1 FROM files WHERE company_id = $1 AND ((dropbox_id IS NOT NULL AND dropbox_id = $2) OR lower(dropbox_path) = lower($3)) LIMIT 1', [companyId, entry.id ?? '', entry.path ?? ''],
))).rows.length > 0;

/**
 * Brings the chosen Dropbox files into a job, with the label the person chose (or, without one, by sub-folder name).
 * `chosen`: [{ id, name, path }] from browse. @returns { added, skipped: [{ name, why }] }
 */
export async function importFiles({ db, connectors, files: store }, ctx, projectId, { chosen, labelIds = [] }) {
  if (!Array.isArray(chosen) || chosen.length === 0 || chosen.length > 50) throw new HttpError(400, 'invalid_files', 'Choose between 1 and 50 files.');
  const { app, tokens } = await openDropbox(db, connectors, ctx.companyId);
  let added = 0;
  const skipped = [];
  for (const c of chosen) {
    const entry = { id: String(c?.id ?? ''), name: String(c?.name ?? '').slice(0, 200), path: String(c?.path ?? '').slice(0, 1000) };
    if (!entry.name || !entry.path.startsWith('/')) { skipped.push({ name: entry.name || 'A file', why: 'not a Dropbox file' }); continue; }
    if (!KINDS.test(entry.name)) { skipped.push({ name: entry.name, why: 'not a PDF, photo, Excel, Word or CSV file' }); continue; }
    if (await alreadyIn(db, ctx.companyId, entry)) { skipped.push({ name: entry.name, why: 'already in Tectura' }); continue; }
    const bytes = await app.download(tokens, entry.id || entry.path);
    if (bytes.length > MAX_FILE_BYTES) { skipped.push({ name: entry.name, why: 'over 25 MB' }); continue; }
    try {
      const made = await withTenant(db, ctx, async (tx) => folders.addFile(tx, ctx, { kind: 'job', id: projectId }, { labelIds: labelIds.length ? labelIds : [await labelFor(tx, ctx.companyId, '')].filter(Boolean), fileName: entry.name, bytes }, store));
      await markFromDropbox(db, ctx.companyId, made.id, entry);
      added += 1;
    } catch (err) {
      if (err instanceof HttpError && err.status < 500 && err.status !== 403 && err.status !== 404) skipped.push({ name: entry.name, why: err.message });
      else throw err;
    }
  }
  return { added, skipped };
}

/**
 * Ties a job to a Dropbox folder (or unties it with an empty path), after checking the person may change the job and
 * the folder is there. Files already in the folder are brought in by the first read (pullFolder).
 */
export async function linkFolder({ db, connectors }, ctx, projectId, path) {
  const at = String(path ?? '').trim() ? folderPath(path) : null;
  const job = (await withTenant(db, ctx, (tx) => tx.query('SELECT id, name FROM projects WHERE id = $1', [projectId]))).rows[0];
  if (!job) throw new HttpError(404, 'project_not_found');
  if (at) {
    const { app, tokens } = await openDropbox(db, connectors, ctx.companyId);
    await app.list(tokens, at);
  }
  await withSystem(db, async (tx) => {
    await tx.query('UPDATE projects SET dropbox_folder = $3, dropbox_cursor = NULL WHERE id = $1 AND company_id = $2', [projectId, ctx.companyId, at]);
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: at ? 'dropbox.folder_linked' : 'dropbox.folder_unlinked', target: `${job.name}${at ? `: ${at}` : ''}`.slice(0, 200) });
  });
  return { folder: at };
}

/**
 * Reads what is new in one job's linked folder (and its sub-folders) and brings it in, up to `limit` files a run; the
 * cursor is kept only once a whole read is done, so a run cut short starts again where it was and skips what came in.
 * @returns { added, skipped }
 */
export async function pullFolder({ db, connectors, files: store }, companyId, projectId, limit = 25) {
  const job = (await withSystem(db, (tx) => tx.query('SELECT dropbox_folder AS folder, dropbox_cursor AS cursor FROM projects WHERE id = $1 AND company_id = $2', [projectId, companyId]))).rows[0];
  if (!job?.folder) return { added: 0, skipped: 0 };
  const { app, tokens, row } = await openDropbox(db, connectors, companyId);
  // The person who connected Dropbox stands for the run; files come in as the company's own.
  const ctx = { companyId, userId: row.connected_by ?? null, role: 'owner', permissions: ['projects.view', 'projects.edit', 'financials.edit'] };
  let page = await app.list(tokens, job.folder, job.cursor ? { cursor: job.cursor } : { recursive: true });
  let added = 0;
  let skipped = 0;
  let whole = true;
  const base = job.folder.toLowerCase();
  for (;;) {
    for (const entry of page.entries) {
      if (entry.tag !== 'file') continue;
      if (added >= limit) { whole = false; break; }
      if (!KINDS.test(entry.name) || entry.size > MAX_FILE_BYTES) { skipped += 1; continue; }
      if (await alreadyIn(db, companyId, entry)) continue;
      const inside = entry.pathLower.startsWith(`${base}/`) ? entry.path.slice(job.folder.length + 1) : entry.name;
      const subfolder = inside.includes('/') ? inside.split('/')[0] : '';
      const bytes = await app.download(tokens, entry.id || entry.path);
      const made = await withSystem(db, async (tx) => folders.addFile(tx, ctx, { kind: 'job', id: projectId }, { labelIds: [await labelFor(tx, companyId, subfolder)].filter(Boolean), fileName: entry.name, bytes }, store)).catch(() => null);
      if (!made) { skipped += 1; continue; }
      await markFromDropbox(db, companyId, made.id, entry);
      added += 1;
    }
    if (!whole || !page.hasMore) break;
    page = await app.list(tokens, job.folder, { cursor: page.cursor });
  }
  if (whole) await withSystem(db, (tx) => tx.query('UPDATE projects SET dropbox_cursor = $3 WHERE id = $1 AND company_id = $2', [projectId, companyId, page.cursor]));
  return { added, skipped };
}

/** Every linked job folder of every company with Dropbox; one failing does not stop the rest. @returns files added */
export async function pullAll(deps) {
  const { rows } = await withSystem(deps.db, (tx) => tx.query(
    `SELECT p.company_id, p.id FROM projects p JOIN connections c ON c.company_id = p.company_id AND c.provider = 'dropbox' AND c.user_id IS NULL AND c.token_cipher IS NOT NULL
      WHERE p.dropbox_folder IS NOT NULL`,
  ));
  let added = 0;
  for (const r of rows) added += (await pullFolder(deps, r.company_id, r.id).catch(() => ({ added: 0 }))).added;
  return added;
}
