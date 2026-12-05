// src/services/monday.js
// Brings a company's jobs over from its Monday.com board, for companies moving
// to Metivo. Serves /api/monday in src/app.js; shown by mondayBoards on
// Settings > Connections > Monday.com (public/app.js).
// Reads: connections (the sealed token), Monday.com boards, status_options,
// projects. Writes: projects, project_tasks, clients (through
// src/services/projects.js), audit_log.
//
// Business and security rules:
//   * Read-only on Monday's side: Metivo asks only to read boards and never
//     changes anything there.
//   * One board item becomes one job. Columns are found by their titles, the
//     way the boards are usually set up: City, Client, Phase, Signature,
//     Description (the job type), Const. Date (start), Walk-Thru Date. The
//     item's group becomes the job's group. Sub-items become the job's
//     schedule, in place of the company's starter steps.
//   * Phase, signature, type and group are tied to the company's own labels
//     by name. A value with no matching label is left empty rather than
//     guessed; labels are managed in Settings.
//   * Money columns (Payment, Contract) are not read: money is entered in
//     Metivo or comes from QuickBooks, and is not for everyone who runs jobs.
//   * A job whose name Metivo already has (archived ones too) is skipped, so
//     importing twice adds nothing.
//   * Only owner and office (settings.manage) may import. The jobs are created
//     as that person, inside their company's transaction.

import { HttpError } from '../errors.js';
import { withSystem, withTenant } from '../db/tenant.js';
import { recordAudit } from './audit.js';
import { createProject } from './projects.js';

const MAX_ITEMS = 2000;
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const key = (value) => clean(value).toLowerCase();

/** "2026-01-12" or "2026-01-12 09:00" as a calendar day; anything else null. */
const dayOf = (text) => { const m = clean(text).match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };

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

/**
 * One board item as the fields of a Metivo job.
 * @param labels the company's labels: Map of "kind|name in lower case" -> id
 */
export function jobFrom(item, labels) {
  const cells = new Map((item.column_values ?? []).map((c) => [key(c.column?.title), clean(c.text)]));
  const cell = (...titles) => { for (const t of titles) { const v = cells.get(t); if (v) return v; } return ''; };
  const label = (kind, text) => labels.get(`${kind}|${key(text)}`) ?? null;
  const description = cell('description', 'type', 'job type');
  const typeId = label('type', description);
  return {
    name: clean(item.name).slice(0, 120),
    clientName: cell('client', 'customer').slice(0, 120),
    city: cell('city').slice(0, 80),
    address: cell('address', 'location').slice(0, 200),
    groupId: label('group', item.group?.title),
    phaseId: label('phase', cell('phase', 'status')),
    signatureStatusId: label('signature', cell('signature')),
    typeId,
    // A description that is not one of the company's job types is kept as a note.
    notes: typeId ? '' : description.slice(0, 4000),
    startDate: dayOf(cell('const. date', 'const date', 'construction date', 'start date', 'start')),
    walkthroughDate: dayOf(cell('walk-thru date', 'walk thru date', 'walk-through date', 'walkthrough date')),
    steps: (item.subitems ?? []).map((s) => clean(s.name).slice(0, 200)).filter(Boolean).slice(0, 100),
  };
}

const ITEM = 'id name group { title } column_values { column { title } text } subitems { name }';

/**
 * Reads one board and adds the jobs Metivo does not have yet.
 * @param ctx the signed-in person's company context
 * @returns {{ added: number, duplicates: number }}
 */
export async function importBoard(deps, ctx, boardId) {
  // Digits only: it is placed in the request to Monday.
  if (!/^\d{1,20}$/.test(String(boardId ?? ''))) throw new HttpError(400, 'invalid_board', 'Choose a board.');
  const { app, tokens } = await tokensFor(deps, ctx.companyId);
  // Everything is read from Monday first, so no database transaction waits on it.
  const items = [];
  let page = (await app.query(tokens, `query { boards(ids: [${boardId}]) { name items_page(limit: 100) { cursor items { ${ITEM} } } } }`)).boards?.[0];
  if (!page) throw new HttpError(404, 'board_not_found', 'That board could not be found in Monday.com.');
  const boardName = clean(page.name).slice(0, 150);
  page = page.items_page;
  while (page) {
    items.push(...(page.items ?? []));
    if (!page.cursor || items.length >= MAX_ITEMS) break;
    page = (await app.query(tokens, `query ($cursor: String!) { next_items_page(limit: 100, cursor: $cursor) { cursor items { ${ITEM} } } }`, { cursor: page.cursor })).next_items_page;
  }

  return withTenant(deps.db, ctx, async (tx) => {
    const labels = new Map((await tx.query('SELECT id, kind, label FROM status_options')).rows.map((l) => [`${l.kind}|${key(l.label)}`, l.id]));
    const have = new Set((await tx.query('SELECT lower(btrim(name)) AS name FROM projects')).rows.map((r) => r.name));
    let added = 0;
    let duplicates = 0;
    for (const item of items) {
      const { steps, ...job } = jobFrom(item, labels);
      if (!job.name) continue;
      if (have.has(key(job.name))) { duplicates += 1; continue; }
      have.add(key(job.name));
      const made = await createProject(tx, ctx, job);
      if (steps.length > 0) {
        // The board's own sub-items are this job's schedule; the starter steps would only repeat them.
        await tx.query('DELETE FROM project_tasks WHERE project_id = $1', [made.id]);
        await tx.query(
          `INSERT INTO project_tasks (company_id, project_id, title, sort_order) SELECT $1, $2, t.title, t.n - 1 FROM unnest($3::text[]) WITH ORDINALITY AS t(title, n)`,
          [ctx.companyId, made.id, steps],
        );
      }
      added += 1;
    }
    if (added > 0) await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'projects.imported', target: `${added} from Monday.com: ${boardName}`.slice(0, 200) });
    return { added, duplicates };
  });
}
