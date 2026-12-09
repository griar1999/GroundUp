// src/services/monday.js
// Brings a company's jobs over from its Monday.com board, for companies moving
// to Metivo: every column, the sub-items, the updates and the files. Serves
// /api/monday in src/app.js; shown by mondayBoards on Settings > Connections >
// Monday.com (public/app.js).
// Reads: connections (the sealed token), Monday.com boards, status_options,
// projects, memberships. Writes: projects, project_tasks, clients (through
// src/services/projects.js), status_options, project_money,
// project_assignments, monday_files (0034), files (through
// src/services/files.js), audit_log.
//
// Business and security rules:
//   * Read-only on Monday's side: Metivo only reads and never changes
//     anything there.
//   * One board item becomes one job. Columns are found by their titles, the
//     way the boards are usually set up: City, Client, Phase, Signature,
//     Description (the job type), Const. Date (start), Walk-Thru Date. The
//     item's group becomes the job's group.
//   * Nothing is dropped. A column Metivo has no field for is kept on the
//     job's notes as "Title: value"; a date column (Floor Schedule) becomes a
//     dated schedule step, done when its partner column (Floor Delivered) says
//     so; the item's updates follow in the notes, oldest first.
//   * Sub-items become the job's schedule, with their date and whether they
//     are done, in place of the company's starter steps.
//   * Group, phase, signature and payment values that the company has no
//     label for are added to its labels, so the board reads as it did in
//     Monday. A job type is only matched ("Remodel - The UPS Store" is a
//     Remodel); the full text stays in the notes.
//   * The PM column is the client's project manager and fills the job's PM.
//     People columns also put the company's members with the same name on
//     the job; the names are kept in the notes either way.
//   * Money stays money: the Payment status, a contract amount and files from
//     a Contract or Bid column are only brought in by someone who may change
//     money (financials.edit), and land where only money people see them.
//     They are never written to the notes, which everyone on the job reads.
//   * Importing again adds nothing twice. A job Metivo already has (by name)
//     is completed instead: only what is still empty is filled in, so a
//     change made in Metivo is never overwritten.
//   * Files are listed at import and fetched afterwards a few at a time
//     (copyFiles), because a request can only carry so much. Monday's links
//     last an hour and are never stored.
//   * Files and updates need the Monday app to be allowed to read them
//     (assets:read, updates:read). Without that the rest still comes in and
//     the answer says what was left out.
//   * Only owner and office (settings.manage) may import. The jobs are created
//     as that person, inside their company's transaction.

import { HttpError } from '../errors.js';
import { withSystem, withTenant } from '../db/tenant.js';
import { recordAudit } from './audit.js';
import { addFile, MAX_FILE_BYTES } from './files.js';
import { createProject, getProject, updateProject } from './projects.js';

const MAX_ITEMS = 2000;
const NOTES_MAX = 4000;
// Grey, as Monday shows a label without a colour; changed in Settings.
const NEW_LABEL_COLOR = '#c4c4c4';
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const key = (value) => clean(value).toLowerCase();

/** "2026-01-12" or "2026-01-12 09:00" as a calendar day; anything else null. */
const dayOf = (text) => { const m = clean(text).match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };
/** The time of day in "2026-01-12 09:00", or null. */
const timeOf = (text) => { const m = clean(text).match(/^\d{4}-\d{2}-\d{2}[ T]([01]\d|2[0-3]):([0-5]\d)/); return m ? `${m[1]}:${m[2]}` : null; };

/**
 * The company's Monday.com tokens, ready to use; 409 when Monday.com is not
 * connected. Monday's refresh token works once, so a refresh is done while the
 * connection's row is locked and the new tokens are stored before anyone can
 * use them: two requests at the same moment can never spend the same one.
 */
async function tokensFor({ db, connectors }, companyId) {
  const app = connectors.app('monday');
  if (!app) throw new HttpError(409, 'monday_not_connected', 'Monday.com is not connected.');
  const tokens = await withSystem(db, async (tx) => {
    const row = (await tx.query(`SELECT id, token_cipher FROM connections WHERE company_id = $1 AND provider = 'monday' AND user_id IS NULL AND token_cipher IS NOT NULL FOR UPDATE`, [companyId])).rows[0];
    if (!row) throw new HttpError(409, 'monday_not_connected', 'Monday.com is not connected.');
    const held = await connectors.open(row.token_cipher);
    if (app.fresh(held)) return held;
    const renewed = await app.refresh(held);
    await tx.query('UPDATE connections SET token_cipher = $1 WHERE id = $2', [await connectors.seal(renewed), row.id]);
    return renewed;
  });
  return { app, tokens };
}

/** The boards the connected Monday.com account can see: [{ id, name, items }]. */
export async function listBoards(deps, companyId) {
  const { app, tokens } = await tokensFor(deps, companyId);
  const data = await app.query(tokens, 'query { boards(limit: 100, state: active, order_by: used_at) { id name items_count type } }');
  // Sub-item boards are listed by Monday as boards of their own; they are not job boards.
  return (data.boards ?? []).filter((b) => b.type !== 'sub_items_board' && !/^Subitems of /i.test(b.name)).map((b) => ({ id: String(b.id), name: clean(b.name).slice(0, 200), items: b.items_count ?? 0 }));
}

// Column titles Metivo has a field for (lower case).
const TITLES = {
  client: ['client', 'customer'],
  city: ['city'],
  address: ['address', 'location'],
  state: ['state'],
  zip: ['zip', 'zip code'],
  phase: ['phase', 'status'],
  signature: ['signature'],
  payment: ['payment', 'payment status'],
  type: ['description', 'type', 'job type'],
  start: ['const. date', 'const date', 'construction date', 'start date', 'start'],
  walk: ['walk-thru date', 'walk thru date', 'walk-through date', 'walkthrough date'],
};
// Titles that mean money: never written to the notes.
const MONEY = /contract|payment|amount|price|invoice|bid|cost|\$/i;
const IGNORED_TYPES = new Set(['subtasks', 'file', 'button', 'item_id', 'creation_log', 'last_updated', 'board_relation', 'mirror']);

/** The folder a Monday file belongs in, from its column (or sub-item) and its name. */
export function folderFor(source, fileName) {
  const text = `${key(source)} ${key(fileName)}`;
  if (/contract|agreement|signed/.test(text)) return 'contracts';
  if (/\bbid|estimate|proposal|quote/.test(text)) return 'bids';
  if (/permit/.test(text)) return 'permits';
  if (/plan|drawing|blueprint/.test(text)) return 'plans';
  if (/photo|picture|\.(jpe?g|png|heic)$/.test(text)) return 'photos';
  return 'other';
}

/**
 * One board item as a Metivo job, before labels are tied: every value the
 * item carries ends up in exactly one of these.
 * @returns {{ job, labels, people, steps, files, money }}
 *   job     text and date fields (name, clientName, city, ..., notes)
 *   labels  { group, phase, signature, type, payment }: the texts in Monday
 *   people  names from people columns
 *   steps   [{ title, done, date, time }]
 *   files   [{ assetId, name, folder }]
 *   money   { contractAmountCents }
 */
export function jobFrom(item) {
  const columns = (item.column_values ?? []).map((c) => ({ title: clean(c.column?.title), type: c.type ?? '', text: clean(c.text), done: c.is_done === true, files: c.files ?? [], used: false }));
  const take = (names) => { const c = columns.find((x) => !x.used && x.text && names.includes(key(x.title))); if (c) c.used = true; return c?.text ?? ''; };

  const job = { name: clean(item.name).slice(0, 120), clientName: take(TITLES.client).slice(0, 120), city: take(TITLES.city).slice(0, 80), address: take(TITLES.address).slice(0, 200), state: take(TITLES.state).slice(0, 40), zip: take(TITLES.zip).slice(0, 12) };
  const start = take(TITLES.start);
  job.startDate = dayOf(start);
  job.walkthroughDate = dayOf(take(TITLES.walk));
  const description = take(TITLES.type);
  const labels = { group: clean(item.group?.title), phase: take(TITLES.phase), signature: take(TITLES.signature), type: description, payment: take(TITLES.payment) };

  // Files, each in the folder its column points to.
  const source = new Map();
  for (const c of columns) for (const f of c.files) if (f?.asset_id) source.set(String(f.asset_id), c.title);
  const files = [];
  const addFiles = (assets, from) => { for (const a of assets ?? []) { const name = clean(a.name).slice(0, 200); if (/^\d{1,20}$/.test(String(a.id)) && name) files.push({ assetId: String(a.id), name, folder: folderFor(source.get(String(a.id)) ?? from, name) }); } };
  addFiles(item.assets, '');

  // Sub-items: the schedule. A sub-item is done when a status column says so; its day is its first date column.
  const steps = [];
  for (const sub of item.subitems ?? []) {
    const title = clean(sub.name).slice(0, 200);
    if (!title) continue;
    const cells = sub.column_values ?? [];
    const when = cells.find((c) => c.type === 'date' && dayOf(c.text));
    steps.push({ title, done: cells.some((c) => c.is_done === true), date: when ? dayOf(when.text) : null, time: when ? timeOf(when.text) : null });
    addFiles(sub.assets, sub.name);
  }

  // Every other date column is a dated step ("Floor Schedule"), done when the
  // status column that starts with the same word says so ("Floor Delivered").
  const stem = (title) => key(title).split(' ')[0].slice(0, 5);
  for (const c of columns) {
    if (c.used || c.type !== 'date' || !dayOf(c.text)) continue;
    c.used = true;
    const partner = columns.find((x) => !x.used && x !== c && x.type !== 'date' && stem(x.title) === stem(c.title) && !MONEY.test(x.title));
    if (partner) partner.used = true;
    steps.push({ title: c.title.slice(0, 200), done: Boolean(partner && (partner.done || /delivered|done|complete/i.test(partner.text))), date: dayOf(c.text), time: timeOf(c.text) });
  }

  const people = [];
  const money = { contractAmountCents: null };
  const lines = [];
  // The job type is only matched to a label, so its full text is always kept.
  if (description) lines.push(description);
  if (timeOf(start)) lines.push(`Start time: ${timeOf(start)}`);
  for (const c of columns) {
    if (c.used || !c.text || IGNORED_TYPES.has(c.type)) continue;
    if (c.type === 'people') people.push(...c.text.split(',').map(clean).filter(Boolean));
    // The PM column is the client's project manager (the person the client hired to coordinate the job), shown on the job card.
    if (key(c.title) === 'pm' && !job.clientPm) job.clientPm = c.text.slice(0, 120);
    if (MONEY.test(c.title)) {
      const amount = Number(c.text.replace(/[$,\s]/g, ''));
      if (c.type === 'numbers' && /contract/i.test(c.title) && Number.isFinite(amount) && amount >= 0 && amount < 1e9) money.contractAmountCents = Math.round(amount * 100);
      continue;
    }
    lines.push(`${c.title}: ${c.text}`);
  }
  // Updates arrive newest first; the notes read oldest first, so a later import only adds to the end.
  const updates = [...(item.updates ?? [])].reverse().map((u) => clean(`${String(u.created_at ?? '').slice(0, 10)} ${clean(u.creator?.name)}: ${clean(u.text_body)}`)).filter((line) => line.length > 12);
  if (updates.length > 0) lines.push('Updates:', ...updates);
  job.notes = lines.join('\n').slice(0, NOTES_MAX);
  return { job, labels, people, steps: steps.slice(0, 200), files, money };
}

const CELLS = 'type text column { title } ... on StatusValue { is_done }';
/** What to ask Monday for each item; files and updates only when the app may read them. */
const itemFields = (may) => `id name group { title }
  column_values { ${CELLS} ${may.files ? '... on FileValue { files { ... on FileAssetValue { asset_id name } } }' : ''} }
  ${may.files ? 'assets { id name }' : ''}
  ${may.updates ? 'updates(limit: 25) { text_body created_at creator { name } }' : ''}
  subitems { name column_values { ${CELLS} } ${may.files ? 'assets { id name }' : ''} }`;

/**
 * Reads one board: adds the jobs Metivo does not have yet, completes the ones
 * it has, and lists the board's files to fetch (copyFiles).
 * @param ctx the signed-in person's company context
 * @returns {{ added: number, updated: number, files: number, missing: string[] }}
 *   files: how many are waiting to be fetched; missing: 'files' and/or 'updates' when Monday does not allow them
 */
export async function importBoard(deps, ctx, boardId) {
  // Digits only: it is placed in the request to Monday.
  if (!/^\d{1,20}$/.test(String(boardId ?? ''))) throw new HttpError(400, 'invalid_board', 'Choose a board.');
  const { app, tokens } = await tokensFor(deps, ctx.companyId);
  const board = (await app.query(tokens, `query { boards(ids: [${boardId}]) { name } }`)).boards?.[0];
  if (!board) throw new HttpError(404, 'board_not_found', 'That board could not be found in Monday.com.');
  const boardName = clean(board.name).slice(0, 150);
  // Monday refuses a whole query that touches something the app may not read, so each is tried on one item first.
  const allowed = (field) => app.query(tokens, `query { boards(ids: [${boardId}]) { items_page(limit: 1) { items { ${field} } } } }`).then(() => true, () => false);
  const may = { files: await allowed('assets { id }'), updates: await allowed('updates(limit: 1) { id }') };
  const fields = itemFields(may);

  // Everything is read from Monday first, so no database transaction waits on it.
  const items = [];
  let page = (await app.query(tokens, `query { boards(ids: [${boardId}]) { items_page(limit: 25) { cursor items { ${fields} } } } }`)).boards?.[0]?.items_page;
  while (page) {
    items.push(...(page.items ?? []));
    if (!page.cursor || items.length >= MAX_ITEMS) break;
    page = (await app.query(tokens, `query ($cursor: String!) { next_items_page(limit: 25, cursor: $cursor) { cursor items { ${fields} } } }`, { cursor: page.cursor })).next_items_page;
  }

  const money = ctx.permissions.includes('financials.edit');
  return withTenant(deps.db, ctx, async (tx) => {
    const labels = new Map((await tx.query('SELECT id, kind, label FROM status_options')).rows.map((l) => [`${l.kind}|${key(l.label)}`, l.id]));
    /** The company's label with this name, added to its list when it has none. */
    const labelId = async (kind, text) => {
      const name = clean(text).slice(0, 60);
      if (!name) return null;
      if (labels.has(`${kind}|${key(name)}`)) return labels.get(`${kind}|${key(name)}`);
      const { rows } = await tx.query(
        `INSERT INTO status_options (company_id, kind, label, color, is_closed, sort_order)
         VALUES ($1, $2, $3, $4, false, (SELECT COALESCE(max(sort_order), -1) + 1 FROM status_options WHERE kind = $2)) RETURNING id`,
        [ctx.companyId, kind, name, NEW_LABEL_COLOR],
      );
      labels.set(`${kind}|${key(name)}`, rows[0].id);
      await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'status.created', target: `${kind}:${name}` });
      return rows[0].id;
    };
    /** A job type is matched, never added: the same name, or one that starts the description ("Remodel - ..."), or shares its first word. */
    const typeId = (text) => {
      const want = key(text);
      if (!want) return null;
      const types = [...labels].filter(([k]) => k.startsWith('type|')).map(([k, id]) => [k.slice(5), id]).sort((a, b) => b[0].length - a[0].length);
      return (types.find(([name]) => want === name) ?? types.find(([name]) => want.startsWith(name)) ?? types.find(([name]) => name.split(' ')[0] === want.split(/[^a-z0-9]+/)[0]))?.[1] ?? null;
    };
    const have = new Map((await tx.query('SELECT id, lower(btrim(name)) AS name FROM projects')).rows.map((r) => [r.name, r.id]));
    const members = new Map((await tx.query(`SELECT u.id, lower(btrim(u.full_name)) AS name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.status = 'active' AND btrim(u.full_name) <> ''`)).rows.map((r) => [r.name, r.id]));

    let added = 0;
    let updated = 0;
    const seen = new Set();
    for (const item of items) {
      const read = jobFrom(item);
      const name = key(read.job.name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const fields = { ...read.job, groupId: await labelId('group', read.labels.group), phaseId: await labelId('phase', read.labels.phase), signatureStatusId: await labelId('signature', read.labels.signature), typeId: typeId(read.labels.type) };
      let projectId = have.get(name);
      let existing = [];
      if (projectId) {
        // Complete the job: only what is still empty. Notes are replaced only
        // while they are still what an import wrote (the new text starts with them).
        const now = await getProject(tx, projectId);
        const patch = {};
        for (const [field, value] of Object.entries(fields)) {
          if (field === 'name' || value === null || value === '') continue;
          if (field === 'notes' ? (!now.notes || (value !== now.notes && value.startsWith(now.notes))) : !now[field]) patch[field] = value;
        }
        if (Object.keys(patch).length > 0) await updateProject(tx, ctx, projectId, patch);
        existing = now.tasks;
        updated += 1;
      } else {
        projectId = (await createProject(tx, ctx, fields)).id;
        have.set(name, projectId);
        // The board's own sub-items are this job's schedule; the starter steps would only repeat them.
        if (read.steps.length > 0) await tx.query('DELETE FROM project_tasks WHERE project_id = $1', [projectId]);
        added += 1;
      }

      // Schedule: a step the job already has (by title) gets its day and "done" if it has none; the rest are added.
      const byTitle = new Map(existing.map((t) => [key(t.title), t]));
      let order = existing.length;
      // A date already past when it comes in from the board recorded when a note was made, not a deadline:
      // it arrives as 'noted' (0043), so it never shows as late.
      for (const step of read.steps) {
        const held = byTitle.get(key(step.title));
        if (held) {
          if ((step.done && !held.isDone) || (step.date && !held.dueDate)) {
            await tx.query("UPDATE project_tasks SET is_done = is_done OR $2, due_time = CASE WHEN due_date IS NULL THEN $4::time ELSE due_time END, date_kind = CASE WHEN due_date IS NULL AND $3::date < (now() AT TIME ZONE 'America/Los_Angeles')::date THEN 'noted' ELSE date_kind END, due_date = COALESCE(due_date, $3::date) WHERE id = $1", [held.id, step.done, step.date, step.time]);
          }
        } else {
          await tx.query("INSERT INTO project_tasks (company_id, project_id, title, is_done, due_date, due_time, sort_order, date_kind) VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $5::date < (now() AT TIME ZONE 'America/Los_Angeles')::date THEN 'noted' ELSE 'due' END)", [ctx.companyId, projectId, step.title, step.done, step.date, step.date ? step.time : null, order]);
          byTitle.set(key(step.title), { isDone: true, dueDate: 'set' });
          order += 1;
        }
      }

      for (const person of read.people) {
        const userId = members.get(key(person));
        if (userId) await tx.query('INSERT INTO project_assignments (company_id, project_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [ctx.companyId, projectId, userId]);
      }

      if (money && (read.labels.payment || read.money.contractAmountCents !== null)) {
        // Fills in only what the job's money card does not have yet.
        await tx.query(
          `INSERT INTO project_money (project_id, company_id, contract_amount_cents, payment_status_id, updated_by) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (project_id) DO UPDATE SET contract_amount_cents = COALESCE(project_money.contract_amount_cents, EXCLUDED.contract_amount_cents),
             payment_status_id = COALESCE(project_money.payment_status_id, EXCLUDED.payment_status_id), updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [projectId, ctx.companyId, read.money.contractAmountCents, await labelId('payment', read.labels.payment), ctx.userId],
        );
      }

      for (const file of read.files) {
        // Contract and bid files are money: left in Monday unless this person may change money.
        if (!money && ['contracts', 'bids'].includes(file.folder)) continue;
        await tx.query('INSERT INTO monday_files (company_id, asset_id, project_id, file_name, folder) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING', [ctx.companyId, file.assetId, projectId, file.name, file.folder]);
      }
    }
    if (added + updated > 0) await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'projects.imported', target: `${added} added, ${updated} completed from Monday.com: ${boardName}`.slice(0, 200) });
    const waiting = (await tx.query('SELECT count(*)::int AS n FROM monday_files WHERE file_id IS NULL AND problem IS NULL')).rows[0].n;
    return { added, updated, files: waiting, missing: Object.entries(may).filter(([, ok]) => !ok).map(([what]) => what) };
  });
}

/** Files from Monday.com: how many are in Metivo, still waiting, and could not be kept. */
export async function fileStatus(tx) {
  return (await tx.query('SELECT count(file_id)::int AS copied, (count(*) FILTER (WHERE file_id IS NULL AND problem IS NULL))::int AS waiting, count(problem)::int AS skipped FROM monday_files')).rows[0];
}

/**
 * Fetches the next few waiting files from Monday.com into their jobs' folders.
 * Called again and again by the screen until nothing is waiting. A file that
 * cannot be kept is marked with the reason and not tried again.
 * @param deps { db, connectors, files } files: where the bytes go
 * @returns {{ copied: number, waiting: number, skipped: number }} totals, as fileStatus
 */
export async function copyFiles(deps, ctx, limit = 6) {
  const waiting = await withTenant(deps.db, ctx, async (tx) => (await tx.query('SELECT asset_id AS "assetId", project_id AS "projectId", file_name AS "fileName", folder FROM monday_files WHERE file_id IS NULL AND problem IS NULL ORDER BY created_at, asset_id LIMIT $1', [limit])).rows);
  if (waiting.length > 0) {
    const { app, tokens } = await tokensFor(deps, ctx.companyId);
    // Ids are digits only (checked when listed and by the table).
    const links = new Map(((await app.query(tokens, `query { assets(ids: [${waiting.map((w) => w.assetId).join(', ')}]) { id public_url file_size } }`)).assets ?? []).map((a) => [String(a.id), a]));
    for (const file of waiting) {
      const asset = links.get(file.assetId);
      let bytes = null;
      let problem = !asset ? 'No longer in Monday.com' : Number(asset.file_size) > MAX_FILE_BYTES ? 'Larger than 25 MB' : null;
      if (!problem) {
        bytes = await app.download(asset.public_url, MAX_FILE_BYTES).catch(() => null);
        if (!bytes || bytes.length === 0) problem = 'Could not be fetched';
      }
      // One transaction per file: a file that is refused does not undo the others.
      await withTenant(deps.db, ctx, async (tx) => {
        let fileId = null;
        if (!problem) {
          try {
            fileId = (await addFile(tx, ctx, { kind: 'job', id: file.projectId }, { folder: file.folder, fileName: file.fileName, bytes }, deps.files)).id;
          } catch (err) {
            if (!(err instanceof HttpError) || err.status >= 500) throw err;
            problem = err.code === 'invalid_file' ? 'Not a kind of file Tectura keeps' : 'Could not be added';
          }
        }
        await tx.query('UPDATE monday_files SET file_id = $2, problem = $3 WHERE asset_id = $1', [file.assetId, fileId, problem]);
      });
    }
  }
  return withTenant(deps.db, ctx, (tx) => fileStatus(tx));
}
