// src/services/dropbox.js
// Keeps a copy of each job's files in the company's own Dropbox, when the
// company has connected Dropbox and switched on "Copy job files to Dropbox"
// (Settings > Connections > Dropbox). Called after a job file is added
// (src/app.js) and once a day for anything still waiting (src/worker.js).
// Reads: connections, files, projects, object storage. Writes: files.dropbox_path,
// connections.synced_at / sync_error (0029, 0031).
//
// Business and security rules:
//   * One way only: Metivo adds files to Dropbox. It never changes or removes
//     anything there, and removing a file in Metivo leaves the Dropbox copy.
//   * Files land in /Metivo/<job name>/<folder>/<file name>. A name that is
//     already taken gets a number added by Dropbox; nothing is overwritten.
//   * Every job folder is copied, Bids and Contracts included. Those two are
//     money inside Metivo, so who can open the Metivo folder in Dropbox is for
//     the company to decide there. Client files (W-9, lien) are not copied.
//   * A copy never gets in the way of the upload itself: failures are kept on
//     the connection (sync_error) and tried again on the next run.
//   * Runs without a signed-in person (the system), so every query names the company.

import { withSystem } from '../db/tenant.js';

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
    `SELECT f.id, f.folder, f.file_name, f.storage_key, p.name AS job FROM files f JOIN projects p ON p.id = f.project_id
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
      const path = bytes ? await app.upload(tokens, `/Metivo/${pathPart(f.job)}/${FOLDER_NAMES[f.folder]}/${pathPart(f.file_name)}`, bytes) : '';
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
