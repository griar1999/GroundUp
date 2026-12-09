// Jobs brought over from a Monday.com board (src/services/monday.js): every
// column lands somewhere (a field, a label, a schedule step, the notes or the
// money card), sub-items become the schedule with their dates, updates and
// files come along when Monday allows them, a second import completes jobs
// instead of repeating them, money stays with money people, only owner/office
// may import, and one company never gets another's board.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { folderFor, jobFrom } from '../src/services/monday.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const col = (title, text, type = 'text', more = {}) => ({ column: { title }, text, type, ...more });
const ITEMS = [
  {
    id: '1', name: 'UPS 8166', group: { title: 'Active' },
    column_values: [col('City', 'Santa Clarita'), col('Client', 'The UPS Store'), col('Phase', 'Permits Approved', 'status'), col('Payment', '50% Received', 'status'), col('Const. Date', '2026-01-12 07:00', 'date'),
      col('Walk-Thru Date', '2026-03-01', 'date'), col('Description', 'Remodel - The UPS Store'), col('PM', 'Pam Pm, Someone Else', 'people'), col('Floor Schedule', '2026-02-02', 'date'), col('Floor Delivered', 'Delivered', 'status'),
      col('Fixture Schedule', '2026-02-10', 'date'), col('Fixtures Delivered', 'Scheduled', 'status'), col('Store #', '8166'), col('Contract Amount', '125,000.50', 'numbers'),
      col('Contract', 'c.pdf', 'file', { files: [{ asset_id: '501', name: 'c.pdf' }] }), col('Subitems', 'Bid Awarded - Contract', 'subtasks')],
    assets: [{ id: '501', name: 'c.pdf' }, { id: '502', name: 'site.png' }, { id: '503', name: 'model.dwg' }],
    updates: [{ text_body: 'Second note', created_at: '2026-01-09T10:00:00Z', creator: { name: 'Al' } }, { text_body: 'First note', created_at: '2026-01-05T10:00:00Z', creator: { name: 'Al' } }],
    subitems: [{ name: 'Bid Awarded - Contract', column_values: [col('Status', 'Done', 'status', { is_done: true })] }, { name: 'Electrical Plans', column_values: [col('Date', '2026-01-20 09:30', 'date')], assets: [{ id: '504', name: 'Electrical plans.pdf' }] }],
  },
  { id: '2', name: 'UPS 8157', group: { title: 'Nowhere' }, column_values: [col('City', 'Bakersfield'), col('Phase', 'Unknown phase', 'status')], subitems: [] },
  { id: '3', name: 'Existing job', group: null, column_values: [col('City', 'Fresno'), col('Client', 'Acme')], subitems: [{ name: 'Framing', column_values: [] }] },
];
const PDF = new TextEncoder().encode('%PDF-1.4 a contract');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function setup() {
  // allow: what the Monday app may read besides boards.
  const asked = Object.assign([], { refreshes: [], life: 3600, allow: { files: true, updates: true }, fetched: [] });
  const fakeMonday = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://files.example/')) {
      asked.fetched.push({ url: u, auth: init.headers?.authorization });
      if (u.endsWith('/503')) return new Response(new TextEncoder().encode('AC1027 drawing'), { status: 200 });
      return new Response(u.endsWith('/502') ? PNG : PDF, { status: 200 });
    }
    // The older token address refuses the codes of a PKCE sign-in, as Monday's does.
    if (u.includes('oauth2/token')) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 });
    if (u.includes('oauth_ms/oauth/token')) {
      if (init.body.get('grant_type') === 'refresh_token') {
        asked.refreshes.push(init.body.get('refresh_token'));
        // Single-use: an old refresh token is refused.
        if (init.body.get('refresh_token') !== `r${asked.refreshes.length}`) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 });
        return new Response(JSON.stringify({ access_token: 'tok', refresh_token: `r${asked.refreshes.length + 1}`, expires_in: asked.life }), { status: 200 });
      }
      asked.verifier = init.body.get('code_verifier');
      return new Response(JSON.stringify({ access_token: 'tok', refresh_token: 'r1', expires_in: asked.life }), { status: 200 });
    }
    const { query } = JSON.parse(init.body);
    asked.push({ query, auth: init.headers.authorization });
    const answer = (data) => new Response(JSON.stringify({ data }), { status: 200 });
    // Monday refuses the whole query when it touches something the app may not read.
    if ((!asked.allow.files && /assets/.test(query)) || (!asked.allow.updates && /updates/.test(query))) return new Response(JSON.stringify({ errors: [{ message: 'Unauthorized field or type', extensions: { code: 'UserUnauthorizedException' } }] }), { status: 200 });
    const strip = (item) => ({ ...item, assets: asked.allow.files ? item.assets : undefined, updates: asked.allow.updates ? item.updates : undefined, subitems: item.subitems.map((sub) => ({ ...sub, assets: asked.allow.files ? sub.assets : undefined })) });
    if (query.includes('assets(ids')) return answer({ assets: [{ id: '501', public_url: 'https://files.example/501', file_size: 19 }, { id: '502', public_url: 'https://files.example/502', file_size: 11 }, { id: '503', public_url: 'https://files.example/503', file_size: 14 }] });
    if (query.includes('next_items_page')) return answer({ next_items_page: { cursor: null, items: ITEMS.slice(2).map(strip) } });
    if (query.includes('items_page')) return answer({ boards: query.includes('[77]') ? [{ name: 'UPS Projects', items_page: { cursor: 'c1', items: ITEMS.slice(0, 2).map(strip) } }] : [] });
    if (query.includes('me {')) return answer({ me: { account: { name: 'Tectura' } } });
    if (query.includes('boards(ids')) return answer({ boards: query.includes('[77]') ? [{ name: 'UPS Projects' }] : [] });
    return answer({ boards: [{ id: 77, name: 'UPS Projects', items_count: 3, type: 'board' }, { id: 78, name: 'Subitems of UPS Projects', items_count: 9, type: 'sub_items_board' }] });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, MONDAY_CLIENT_ID: 'id', MONDAY_CLIENT_SECRET: 'secret' }, fakeMonday);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam', { name: 'Pam Pm' }), olga: person('olga') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['olga', 'office']]) {
    const invite = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: invite.token });
  }
  const connect = async (user) => {
    const url = new URL((await call(user, 'POST', '/api/connections/monday/connect')).body.url);
    await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': user } });
    return url;
  };
  return { db, connectors, call, connect, asked };
}

test('every value on an item lands somewhere: a field, a label, a step, a file, money or the notes', () => {
  const { job, labels, people, steps, files, money } = jobFrom(ITEMS[0]);
  assert.deepEqual([job.name, job.city, job.clientName, job.startDate, job.walkthroughDate], ['UPS 8166', 'Santa Clarita', 'The UPS Store', '2026-01-12', '2026-03-01']);
  assert.deepEqual(labels, { group: 'Active', phase: 'Permits Approved', signature: '', type: 'Remodel - The UPS Store', payment: '50% Received' });
  assert.deepEqual(people, ['Pam Pm', 'Someone Else']);
  assert.deepEqual(steps, [
    { title: 'Bid Awarded - Contract', done: true, date: null, time: null },
    { title: 'Electrical Plans', done: false, date: '2026-01-20', time: '09:30' },
    { title: 'Floor Schedule', done: true, date: '2026-02-02', time: null },
    { title: 'Fixture Schedule', done: false, date: '2026-02-10', time: null },
  ]);
  assert.deepEqual(files, [{ assetId: '501', name: 'c.pdf', folder: 'contracts' }, { assetId: '502', name: 'site.png', folder: 'photos' }, { assetId: '503', name: 'model.dwg', folder: 'other' }, { assetId: '504', name: 'Electrical plans.pdf', folder: 'plans' }]);
  assert.equal(money.contractAmountCents, 12500050);
  assert.equal(job.notes, ['Remodel - The UPS Store', 'Start time: 07:00', 'PM: Pam Pm, Someone Else', 'Store #: 8166', 'Updates:', '2026-01-05 Al: First note', '2026-01-09 Al: Second note'].join('\n'));
  assert.ok(!/50%|125/.test(job.notes), 'money never reaches the notes');
  assert.equal(folderFor('Bid', 'x.pdf'), 'bids');
  assert.equal(folderFor('', 'Permit card.pdf'), 'permits');
});

test('a board comes in whole; importing again completes jobs instead of repeating them', async () => {
  const { db, connectors, call, connect, asked } = await setup();
  assert.equal((await call('alice', 'GET', '/api/monday')).status, 409, 'not connected yet');
  const url = await connect('alice');
  assert.equal(url.origin + url.pathname, 'https://auth.monday.com/oauth2/authorize');
  // PKCE: the address carries only the hash of the secret that is sent with the code.
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(asked.verifier).digest('base64url'));
  assert.ok(asked.verifier.length >= 43);
  assert.equal((await call('alice', 'GET', '/api/connections')).body.find((c) => c.provider === 'monday').accountLabel, 'Tectura');
  assert.deepEqual((await call('alice', 'GET', '/api/monday')).body, { boards: [{ id: '77', name: 'UPS Projects', items: 3 }], files: { copied: 0, waiting: 0, skipped: 0 } });
  for (const path of ['/api/monday/import', '/api/monday/files']) assert.equal((await call('pam', 'POST', path, { boardId: '77' })).status, 403);
  assert.equal((await call('pam', 'GET', '/api/monday')).status, 403);
  assert.equal((await call('alice', 'POST', '/api/monday/import', { boardId: '77) { id } } #' })).status, 400, 'only digits reach Monday');
  assert.equal((await call('alice', 'POST', '/api/monday/import', { boardId: '5' })).status, 404);

  // A job Metivo already has, with something typed on it that must survive.
  const mine = (await call('alice', 'POST', '/api/projects', { name: 'existing JOB', city: 'Typed here' })).body;
  // First while Monday does not allow files or updates: everything else still comes in.
  asked.allow = { files: false, updates: false };
  assert.deepEqual((await call('alice', 'POST', '/api/monday/import', { boardId: '77' })).body, { added: 2, updated: 1, files: 0, missing: ['files', 'updates'] });
  asked.allow = { files: true, updates: true };
  assert.deepEqual((await call('alice', 'POST', '/api/monday/import', { boardId: '77' })).body, { added: 0, updated: 3, files: 4, missing: [] });
  assert.ok(asked.every((a) => a.auth === 'Bearer tok' && !/mutation/i.test(a.query)), 'reads only');

  const options = (await call('alice', 'GET', '/api/settings/statuses')).body;
  const label = (id) => options.find((o) => o.id === id)?.label;
  const jobs = (await call('alice', 'GET', '/api/projects')).body;
  assert.equal(jobs.length, 3);
  const job = jobs.find((j) => j.name === 'UPS 8166');
  const full = (await call('alice', 'GET', `/api/projects/${job.id}`)).body;
  assert.deepEqual([full.city, full.clientName, full.startDate, full.walkthroughDate], ['Santa Clarita', 'The UPS Store', '2026-01-12', '2026-03-01']);
  // Labels the company did not have were added; the job type was matched by how the description starts.
  assert.deepEqual([label(full.groupId), label(full.phaseId), label(full.typeId)], ['Active', 'Permits Approved', 'Remodel']);
  assert.equal(label(jobs.find((j) => j.name === 'UPS 8157').phaseId), 'Unknown phase');
  assert.equal(options.filter((o) => o.label === 'Active').length, 1, 'a label is added once');
  // The second import added the updates to the notes the first one wrote.
  assert.ok(full.notes.startsWith('Remodel - The UPS Store\nStart time: 07:00\nPM: Pam Pm') && full.notes.endsWith('2026-01-09 Al: Second note'));
  assert.deepEqual(full.tasks.map((t) => [t.title, t.isDone, t.dueDate, t.dueTime]).sort(), [
    ['Bid Awarded - Contract', true, null, null], ['Electrical Plans', false, '2026-01-20', '09:30'], ['Fixture Schedule', false, '2026-02-10', null], ['Floor Schedule', true, '2026-02-02', null],
  ]);
  // The PM column put the member of that name on the job.
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}/crew`)).body.filter((p) => p.assigned).map((p) => p.name), ['Pam Pm']);
  // Money went to the money card only.
  const money = (await call('alice', 'GET', `/api/projects/${job.id}/money`)).body;
  assert.deepEqual([money.contractAmountCents, label(money.paymentStatusId)], [12500050, '50% Received']);
  // The job that was already there kept what was typed and gained the rest.
  const kept = (await call('alice', 'GET', `/api/projects/${mine.id}`)).body;
  assert.deepEqual([kept.city, kept.clientName], ['Typed here', 'Acme']);
  assert.ok(kept.tasks.some((t) => t.title === 'Framing') && kept.tasks.length > 1, 'its own steps stay, the sub-item is added');

  // Files: fetched a few at a time, each into its folder; what cannot be kept is marked, not retried.
  assert.deepEqual((await call('alice', 'POST', '/api/monday/files')).body, { copied: 2, waiting: 0, skipped: 2 });
  assert.ok(asked.fetched.length === 3 && asked.fetched.every((f) => f.auth === undefined), 'no token is sent to the file links; the file Monday no longer has is not fetched');
  const files = (await call('alice', 'GET', `/api/projects/${job.id}/files`)).body;
  assert.deepEqual(files.map((f) => `${f.folder}/${f.fileName}`).sort(), ['contracts/c.pdf', 'photos/site.png']);
  assert.deepEqual((await db.query('SELECT asset_id, problem FROM monday_files WHERE problem IS NOT NULL ORDER BY asset_id')).rows, [{ asset_id: '503', problem: 'Not a kind of file Tectura keeps' }, { asset_id: '504', problem: 'No longer in Monday.com' }]);
  // Importing once more brings no file twice.
  assert.deepEqual((await call('alice', 'POST', '/api/monday/import', { boardId: '77' })).body, { added: 0, updated: 3, files: 0, missing: [] });
  assert.deepEqual((await call('alice', 'POST', '/api/monday/files')).body, { copied: 2, waiting: 0, skipped: 2 });
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}`)).body.tasks.length, 4, 'no step twice');
  // A PM sees the job but none of its money files.
  assert.deepEqual((await call('pam', 'GET', `/api/projects/${job.id}/files`)).body.map((f) => f.folder), ['photos']);

  // The access token is still good, so nothing was refreshed. Once it is about to
  // run out, each use refreshes with the newest single-use refresh token.
  assert.deepEqual(asked.refreshes, []);
  asked.life = 60;
  await db.query(`UPDATE connections SET token_cipher = $1 WHERE provider = 'monday'`, [await connectors.seal({ accessToken: 'tok', refreshToken: 'r1', expiresAt: Date.now() - 1000 })]);
  assert.equal((await call('alice', 'GET', '/api/monday')).status, 200);
  assert.equal((await call('alice', 'GET', '/api/monday')).status, 200);
  assert.deepEqual(asked.refreshes, ['r1', 'r2'], 'the rotated refresh token was stored and used next');
  // The other company is not connected and has none of it.
  assert.equal((await call('bob', 'POST', '/api/monday/import', { boardId: '77' })).status, 409);
  assert.equal((await call('bob', 'GET', '/api/projects')).body.length, 0);
});

test('someone who may not change money imports no payment status, contract amount or contract file', async () => {
  const { db, call, connect } = await setup();
  await connect('alice');
  assert.deepEqual((await call('olga', 'POST', '/api/monday/import', { boardId: '77' })).body, { added: 3, updated: 0, files: 3, missing: [] });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM project_money')).rows[0].n, 0);
  assert.deepEqual((await db.query('SELECT folder FROM monday_files ORDER BY folder')).rows.map((r) => r.folder), ['other', 'photos', 'plans']);
});
