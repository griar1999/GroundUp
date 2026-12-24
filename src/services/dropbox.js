// src/services/dropbox.js
// The company's Dropbox and its jobs' files, both ways:
//   * copyPending / copyAll: keeps a copy of each job's files in Dropbox, when the company has connected Dropbox and
//     switched on "Copy job files to Dropbox" (Settings > Connections > Dropbox). Called after a job file is added
//     (src/app.js) and once a day for anything still waiting (src/worker.js). Only jobs tied to their own Dropbox folder
//     (0069 projects.dropbox_folder) get copies, straight into that folder.
//   * browse / importFiles: a job's Files tab picks files in Dropbox and brings them into the job (owner, 2026-12-14).
//   * linkFolder / pullFolder / pullAll: a job tied to a Dropbox folder gets what is added there (Sync now, and daily).
//   * findJobFolders / linkFolders: Settings > Connections > Dropbox finds every job's folder at once under the company's
//     jobs folder (<jobs folder>/<client>/<Approved|Completed>/<UPS 6626 ...>) and links the ones the person ticks.
// Reads: connections, files, file_labels, projects, object storage. Writes: files (new job files, dropbox_path,
// dropbox_id), projects.dropbox_folder / dropbox_folder_id / dropbox_cursor, connections.synced_at / sync_error
// (0029, 0031, 0069, 0081).
//
// Business and security rules:
//   * Tectura adds files to Dropbox and reads them; it never changes or removes anything there, and removing a file
//     in Tectura leaves the Dropbox copy (and the other way round).
//   * Copies land straight in the job's linked folder, no sub-folders (owner, 2026-12-22: "too many subfolders"; the
//     company already keeps a folder per job, so Tectura makes no folders of its own). Jobs with no linked folder get
//     no copies. A name that is already taken gets a number added by Dropbox; nothing is overwritten.
//   * A linked folder is followed by Dropbox's id (0081), so moving it from Approved to Completed, or renaming it,
//     keeps the link.
//   * Every job folder is copied, Bids and Contracts included. Those two are
//     money inside Tectura, so who can open the job folders in Dropbox is for
//     the company to decide there. Client files (W-9, lien) are not copied.
//   * A copy never gets in the way of the upload itself: failures are kept on
//     the connection (sync_error) and tried again on the next run.
//   * Runs without a signed-in person (the system), so every query names the company.

import { withSystem, withTenant } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import * as folders from './files.js';
import { lockFilter, relock } from './jobfiles.js';

const { MAX_FILE_BYTES } = folders;
// The old folder names, still matched when a sub-folder of a linked job folder names a file's label.
const FOLDER_NAMES = { plans: 'Plans', permits: 'Permits', photos: 'Photos', bids: 'Bids', contracts: 'Contracts', other: 'Other' };
// Where the owner's job folders are (owner, 2026-12-22): Ventures > Tectura > UPS Stores > Approved / Completed.
// "Folder with the job folders" on the Dropbox connection changes it.
export const DEFAULT_JOBS_FOLDER = '/Ventures/Tectura';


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
    `SELECT f.id, f.file_name, f.storage_key, p.id AS "jobId"
       FROM files f JOIN projects p ON p.id = f.project_id
      WHERE f.company_id = $1 AND f.dropbox_path IS NULL AND p.dropbox_folder IS NOT NULL ORDER BY f.created_at LIMIT $2`,
    [companyId, limit],
  ))).rows;
  if (waiting.length === 0) return 0;
  let copied = 0;
  try {
    // Dropbox access tokens last about four hours; the refresh token does not change.
    const tokens = await app.refresh(await connectors.open(row.token_cipher));
    const folderOf = new Map();
    for (const f of waiting) {
      // Where the job's folder is now (it may have moved since it was linked), looked up once a run per job.
      if (!folderOf.has(f.jobId)) folderOf.set(f.jobId, await currentFolder(db, app, tokens, companyId, f.jobId));
      const folder = folderOf.get(f.jobId);
      if (!folder) continue;
      const bytes = await files.get(f.storage_key);
      // Bytes gone from storage: nothing to copy, and nothing to retry forever (an empty path marks it done).
      // Straight into the job's folder; no label sub-folders, the label stays on the file in Tectura.
      const made = bytes ? await app.upload(tokens, `${folder}/${pathPart(f.file_name)}`, bytes) : { path: '', id: null };
      await sys((tx) => tx.query('UPDATE files SET dropbox_path = $1, dropbox_id = COALESCE($4, dropbox_id) WHERE id = $2 AND company_id = $3', [made.path.slice(0, 1000), f.id, companyId, made.id ? String(made.id).slice(0, 200) : null]));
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
  for (const r of rows) {
    // Out of time in the daily run (see pullAll): the files keep waiting and go tomorrow.
    if (deps.deadline && Date.now() > deps.deadline) break;
    copied += await copyPending(deps, r.company_id, limit).catch(() => 0);
  }
  return copied;
}

/** For the Dropbox connection screen: how many job files are copied and how many wait. */
export async function copyStatus(tx) {
  return (await tx.query(
    `SELECT count(*) FILTER (WHERE f.dropbox_path IS NOT NULL)::int AS copied, count(*) FILTER (WHERE f.dropbox_path IS NULL)::int AS waiting,
            (SELECT count(*)::int FROM projects WHERE dropbox_folder IS NOT NULL) AS linked,
            (SELECT c.sync_error FROM connections c WHERE c.provider = 'dropbox' AND c.user_id IS NULL) AS error
       FROM files f JOIN projects p ON p.id = f.project_id WHERE p.dropbox_folder IS NOT NULL`,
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
export async function openDropbox(db, connectors, companyId) {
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
  // Locked job folders (0082) are left out for people other than owner and office, and cannot be opened by them.
  const hidden = await lockFilter(db, ctx);
  if (hidden(at)) throw new HttpError(403, 'forbidden', 'That folder is locked.');
  const entries = (await listAll(app, tokens, at)).filter((e) => !hidden(e.path));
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
// With its Dropbox path known, the file is locked at once if it sits in a locked folder (src/services/jobfiles.js).
const markFromDropbox = (db, companyId, fileId, entry) => withSystem(db, async (tx) => {
  const { rows } = await tx.query('UPDATE files SET dropbox_id = $3, dropbox_path = $4 WHERE id = $1 AND company_id = $2 RETURNING project_id', [fileId, companyId, String(entry.id ?? '').slice(0, 200) || null, String(entry.path ?? '').slice(0, 1000)]);
  if (rows[0]?.project_id) await relock(tx, companyId, rows[0].project_id);
});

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
  const hidden = await lockFilter(db, ctx);
  let added = 0;
  const skipped = [];
  for (const c of chosen) {
    const entry = { id: String(c?.id ?? ''), name: String(c?.name ?? '').slice(0, 200), path: String(c?.path ?? '').slice(0, 1000) };
    if (!entry.name || !entry.path.startsWith('/')) { skipped.push({ name: entry.name || 'A file', why: 'not a Dropbox file' }); continue; }
    if (hidden(entry.path)) { skipped.push({ name: entry.name, why: 'in a locked folder' }); continue; }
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
  // A job with a store number links only to a folder named for it (or one inside it). Owner, 2026-12-22: linking UPS
  // 6626 to the whole "UPS Stores" folder brought every store's files into that one job.
  const key = storeKey(job.name);
  if (at && key && !at.split('/').some((part) => storeKey(part) === key)) {
    throw new HttpError(400, 'dropbox_wrong_folder', `That folder is not ${job.name}’s own folder. Pick the folder whose name starts with ${job.name}.`);
  }
  let found = null;
  if (at) {
    const { app, tokens } = await openDropbox(db, connectors, ctx.companyId);
    found = app.metadata ? await app.metadata(tokens, at) : (await app.list(tokens, at), { tag: 'folder', path: at, id: null });
    if (!found || found.tag !== 'folder') throw new HttpError(404, 'dropbox_not_found', 'That Dropbox folder is not there any more.');
  }
  await withSystem(db, async (tx) => {
    // Kept by Dropbox's id as well as its path, so the link follows the folder when it is moved or renamed (0081).
    await tx.query('UPDATE projects SET dropbox_folder = $3, dropbox_folder_id = $4, dropbox_cursor = NULL WHERE id = $1 AND company_id = $2', [projectId, ctx.companyId, found ? found.path || at : null, found?.id ? String(found.id).slice(0, 200) : null]);
    await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: at ? 'dropbox.folder_linked' : 'dropbox.folder_unlinked', target: `${job.name}${at ? `: ${at}` : ''}`.slice(0, 200) });
    await relock(tx, ctx.companyId, projectId);
  });
  return { folder: found ? found.path || at : null };
}

/**
 * Reads what is new in one job's linked folder (and its sub-folders) and brings it in, up to `limit` files a run; the
 * cursor is kept only once a whole read is done, so a run cut short starts again where it was and skips what came in.
 * @returns { added, skipped }
 */
export async function pullFolder({ db, connectors, files: store, deadline }, companyId, projectId, limit = 25) {
  const linked = (await withSystem(db, (tx) => tx.query('SELECT dropbox_folder AS folder FROM projects WHERE id = $1 AND company_id = $2', [projectId, companyId]))).rows[0];
  if (!linked?.folder) return { added: 0, skipped: 0, more: false };
  const { app, tokens, row } = await openDropbox(db, connectors, companyId);
  // Followed first: a folder moved from Approved to Completed gets its new path and is read afresh.
  if (!(await currentFolder(db, app, tokens, companyId, projectId))) return { added: 0, skipped: 0, more: false };
  const job = (await withSystem(db, (tx) => tx.query('SELECT dropbox_folder AS folder, dropbox_cursor AS cursor FROM projects WHERE id = $1 AND company_id = $2', [projectId, companyId]))).rows[0];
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
      // Out of files for this run, or out of time in the daily run (pullAll's deadline): the rest waits for the next.
      if (added >= limit || (deadline && Date.now() > deadline)) { whole = false; break; }
      if (!KINDS.test(entry.name) || entry.size > MAX_FILE_BYTES) { skipped += 1; continue; }
      if (await alreadyIn(db, companyId, entry)) continue;
      const inside = entry.pathLower.startsWith(`${base}/`) ? entry.path.slice(job.folder.length + 1) : entry.name;
      const subfolder = inside.includes('/') ? inside.split('/')[0] : '';
      const bytes = await app.download(tokens, entry.id || entry.path);
      // Asked again just before saving: two reads of the same folder at once (a link tapped twice) brought each file in twice.
      if (await alreadyIn(db, companyId, entry)) continue;
      const made = await withSystem(db, async (tx) => folders.addFile(tx, ctx, { kind: 'job', id: projectId }, { labelIds: [await labelFor(tx, companyId, subfolder)].filter(Boolean), fileName: entry.name, bytes }, store)).catch(() => null);
      if (!made) { skipped += 1; continue; }
      await markFromDropbox(db, companyId, made.id, entry);
      added += 1;
    }
    if (!whole || !page.hasMore) break;
    page = await app.list(tokens, job.folder, { cursor: page.cursor });
  }
  if (whole) await withSystem(db, (tx) => tx.query('UPDATE projects SET dropbox_cursor = $3 WHERE id = $1 AND company_id = $2', [projectId, companyId, page.cursor]));
  // more: the run stopped at its limit, so the person's screen asks again for the rest.
  return { added, skipped, more: !whole };
}

/**
 * Every linked job folder of every company with Dropbox; one failing does not stop the rest. @returns files added
 * deps.deadline (a Date.now() time): stop starting folders and files after it. The daily run is cut off by Cloudflare
 * after 15 minutes, and reading dozens of newly linked folders full of plan PDFs took longer than that (Dec 23 and 24,
 * 2026: every step after Dropbox, QuickBooks and the bank feed included, never ran). A run that stops at the deadline
 * keeps no cursor for the unfinished folder, so the next day carries on and skips what already came in. The folders are
 * taken in random order so the same ones are not always the ones left for tomorrow.
 */
export async function pullAll(deps) {
  const { rows } = await withSystem(deps.db, (tx) => tx.query(
    `SELECT p.company_id, p.id FROM projects p JOIN connections c ON c.company_id = p.company_id AND c.provider = 'dropbox' AND c.user_id IS NULL AND c.token_cipher IS NOT NULL
      WHERE p.dropbox_folder IS NOT NULL ORDER BY random()`,
  ));
  let added = 0;
  for (const r of rows) {
    if (deps.deadline && Date.now() > deps.deadline) break;
    added += (await pullFolder(deps, r.company_id, r.id).catch(() => ({ added: 0 }))).added;
  }
  return added;
}

/**
 * Where a linked job folder is now. Followed by Dropbox's id (0081): when the folder was moved or renamed (Approved to
 * Completed), the new path is kept and the folder is read afresh. Folders linked before 0081 get their id on the way.
 * @returns the folder's path, or null when it is gone from Dropbox (the link stays; nothing is copied or read)
 */
async function currentFolder(db, app, tokens, companyId, projectId) {
  const job = (await withSystem(db, (tx) => tx.query('SELECT dropbox_folder AS folder, dropbox_folder_id AS "folderId" FROM projects WHERE id = $1 AND company_id = $2', [projectId, companyId]))).rows[0];
  if (!job?.folder) return null;
  if (!app.metadata) return job.folder;
  const now = await app.metadata(tokens, job.folderId || job.folder);
  if (!now || now.tag !== 'folder') return null;
  if (now.path !== job.folder || !job.folderId) {
    // A new path means the old cursor describes another place: start the read again (files already in are skipped).
    await withSystem(db, (tx) => tx.query(
      'UPDATE projects SET dropbox_folder = $3, dropbox_folder_id = $4, dropbox_cursor = CASE WHEN dropbox_folder = $3 THEN dropbox_cursor END WHERE id = $1 AND company_id = $2',
      [projectId, companyId, String(now.path).slice(0, 1000), now.id ? String(now.id).slice(0, 200) : job.folderId],
    ));
    // The job's files keep their place: their Dropbox paths move with the folder, so the Files tab's folders and the
    // folder locks (0082) still find them.
    if (now.path !== job.folder) {
      await withSystem(db, async (tx) => {
        await tx.query(
          `UPDATE files SET dropbox_path = $4 || substr(dropbox_path, length($3) + 1)
            WHERE company_id = $1 AND project_id = $2 AND starts_with(lower(dropbox_path), lower($3) || '/')`,
          [companyId, projectId, job.folder, String(now.path).slice(0, 1000)],
        );
        await relock(tx, companyId, projectId);
      });
    }
  }
  return now.path;
}

/** "UPS 6626 Café Remodel" and "UPS 6626 - Tucson" both give "ups 6626": a word and a store number, how folders are named. */
export const storeKey = (name) => {
  const m = String(name ?? '').match(/\b([a-z]+)[\s#-]*(\d{3,6})\b/i);
  return m ? `${m[1].toLowerCase()} ${m[2]}` : null;
};

/**
 * Settings > Connections > Dropbox > Find job folders: every job folder under the company's jobs folder, matched to
 * jobs by store key. Looks up to three levels down (<client>/<Approved|Completed>/<job folder>) and stops at a folder
 * that matches, so a job's own sub-folders are never read. Nothing is linked here; the person ticks what to link.
 * @returns { root, jobs: [{ id, name, linked, folders: [{ name, path, where }] }], unmatched }
 */
export async function findJobFolders({ db, connectors }, ctx) {
  const { app, tokens, row } = await openDropbox(db, connectors, ctx.companyId);
  const settings = (await withSystem(db, (tx) => tx.query('SELECT settings FROM connections WHERE id = $1', [row.id]))).rows[0]?.settings ?? {};
  const root = folderPath(settings.jobsFolder || DEFAULT_JOBS_FOLDER);
  const found = [];
  let level = [{ path: root, where: [] }];
  for (let depth = 0; depth < 3 && level.length; depth += 1) {
    const next = [];
    for (const at of level.slice(0, 60)) {
      let entries;
      try { entries = await listAll(app, tokens, at.path); } catch (err) {
        if (depth === 0 && err instanceof HttpError && err.code === 'dropbox_not_found') throw new HttpError(404, 'dropbox_not_found', `There is no ${root} folder in Dropbox. Set "Folder with the job folders" on the Dropbox page.`);
        throw err;
      }
      for (const e of entries.filter((x) => x.tag === 'folder')) {
        const key = storeKey(e.name);
        if (key) found.push({ key, name: e.name, path: e.path, where: at.where.join(' / ') });
        else next.push({ path: e.path, where: [...at.where, e.name] });
      }
    }
    level = next;
  }
  const jobs = (await withTenant(db, ctx, (tx) => tx.query('SELECT id, name, dropbox_folder AS linked FROM projects ORDER BY name'))).rows;
  const used = new Set();
  const out = [];
  for (const j of jobs) {
    const key = storeKey(j.name);
    const folders = key ? found.filter((f) => f.key === key) : [];
    if (folders.length === 0) continue;
    folders.forEach((f) => used.add(f.path));
    out.push({ id: j.id, name: j.name, linked: j.linked, folders: folders.map(({ name, path, where }) => ({ name, path, where })) });
  }
  return { root, jobs: out, unmatched: found.filter((f) => !used.has(f.path)).length };
}

/** Links many jobs to their folders at once (Find job folders). Each is checked as linkFolder does. @returns { linked } */
export async function linkFolders(deps, ctx, links) {
  if (!Array.isArray(links) || links.length === 0 || links.length > 300) throw new HttpError(400, 'invalid_links', 'Choose between 1 and 300 jobs.');
  let linked = 0;
  for (const l of links) {
    if (!String(l?.path ?? '').trim()) continue;
    await linkFolder(deps, ctx, String(l.jobId ?? ''), l.path);
    linked += 1;
  }
  return { linked };
}
