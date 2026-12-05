// Jobs brought over from a Monday.com board (src/services/monday.js): columns
// found by title, labels tied by name, sub-items become the schedule, money
// columns are not read, a second import adds nothing, only owner/office may
// import, and one company never gets another's board.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { jobFrom } from '../src/services/monday.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const col = (title, text) => ({ column: { title }, text });
const ITEMS = [
  { id: '1', name: 'UPS 8166', group: { title: 'Active' }, column_values: [col('City', 'Santa Clarita'), col('Client', 'The UPS Store'), col('Phase', 'Permits Approved'), col('Payment', '50% Received'), col('Const. Date', '2026-01-12 07:00'), col('Walk-Thru Date', '2026-03-01'), col('Description', 'Remodel')], subitems: [{ name: 'Bid Awarded - Contract' }, { name: 'Electrical Plans' }] },
  { id: '2', name: 'UPS 8157', group: { title: 'Nowhere' }, column_values: [col('City', 'Bakersfield'), col('Phase', 'Unknown phase')], subitems: [] },
  { id: '3', name: 'Existing job', group: null, column_values: [], subitems: [] },
];

async function setup() {
  const asked = Object.assign([], { refreshes: [], life: 3600 });
  const fakeMonday = async (url, init = {}) => {
    const u = String(url);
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
    if (query.includes('next_items_page')) return new Response(JSON.stringify({ data: { next_items_page: { cursor: null, items: ITEMS.slice(2) } } }), { status: 200 });
    if (query.includes('items_page')) return new Response(JSON.stringify({ data: { boards: query.includes('[77]') ? [{ name: 'UPS Projects', items_page: { cursor: 'c1', items: ITEMS.slice(0, 2) } }] : [] } }), { status: 200 });
    if (query.includes('me {')) return new Response(JSON.stringify({ data: { me: { account: { name: 'Tectura' } } } }), { status: 200 });
    return new Response(JSON.stringify({ data: { boards: [{ id: 77, name: 'UPS Projects', items_count: 3, type: 'board' }, { id: 78, name: 'Subitems of UPS Projects', items_count: 9, type: 'sub_items_board' }] } }), { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, MONDAY_CLIENT_ID: 'id', MONDAY_CLIENT_SECRET: 'secret' }, fakeMonday);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const pm = (await call('alice', 'POST', '/api/invitations', { email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: pm.token });
  const connect = async (user) => {
    const url = new URL((await call(user, 'POST', '/api/connections/monday/connect')).body.url);
    await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': user } });
    return url;
  };
  return { db, connectors, call, connect, asked };
}

test('an item becomes a job by its column titles; unknown labels are left empty', () => {
  const labels = new Map([['phase|permits approved', 'P1'], ['group|active', 'G1'], ['type|remodel', 'T1']]);
  const job = jobFrom(ITEMS[0], labels);
  assert.deepEqual([job.name, job.city, job.clientName, job.phaseId, job.groupId, job.typeId, job.notes, job.startDate, job.walkthroughDate], ['UPS 8166', 'Santa Clarita', 'The UPS Store', 'P1', 'G1', 'T1', '', '2026-01-12', '2026-03-01']);
  assert.deepEqual(job.steps, ['Bid Awarded - Contract', 'Electrical Plans']);
  assert.ok(!JSON.stringify(job).includes('50%'), 'the payment column is not read');
  const other = jobFrom(ITEMS[1], labels);
  assert.deepEqual([other.phaseId, other.groupId], [null, null]);
});

test('a board comes in once, as jobs with their schedule; roles and companies are kept apart', async () => {
  const { db, connectors, call, connect, asked } = await setup();
  assert.equal((await call('alice', 'GET', '/api/monday')).status, 409, 'not connected yet');
  const url = await connect('alice');
  assert.equal(url.origin + url.pathname, 'https://auth.monday.com/oauth2/authorize');
  // PKCE: the address carries only the hash of the secret that is sent with the code.
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(asked.verifier).digest('base64url'));
  assert.ok(asked.verifier.length >= 43);
  assert.equal((await call('alice', 'GET', '/api/connections')).body.find((c) => c.provider === 'monday').accountLabel, 'Tectura');
  assert.deepEqual((await call('alice', 'GET', '/api/monday')).body.boards, [{ id: '77', name: 'UPS Projects', items: 3 }]);
  assert.equal((await call('pam', 'GET', '/api/monday')).status, 403);
  assert.equal((await call('pam', 'POST', '/api/monday/import', { boardId: '77' })).status, 403);
  assert.equal((await call('alice', 'POST', '/api/monday/import', { boardId: '77) { id } } #' })).status, 400, 'only digits reach Monday');
  assert.equal((await call('alice', 'POST', '/api/monday/import', { boardId: '5' })).status, 404);
  await call('alice', 'POST', '/api/projects', { name: 'existing JOB' });
  assert.deepEqual((await call('alice', 'POST', '/api/monday/import', { boardId: '77' })).body, { added: 2, duplicates: 1 });
  assert.ok(asked.every((a) => a.auth === 'Bearer tok' && !/mutation/i.test(a.query)), 'reads only');
  const jobs = (await call('alice', 'GET', '/api/projects')).body;
  const job = jobs.find((j) => j.name === 'UPS 8166');
  assert.deepEqual([job.city, job.clientName, job.startDate], ['Santa Clarita', 'The UPS Store', '2026-01-12']);
  const full = (await call('alice', 'GET', `/api/projects/${job.id}`)).body;
  assert.deepEqual(full.tasks.map((t) => t.title), ['Bid Awarded - Contract', 'Electrical Plans']);
  // The item without sub-items keeps the company's starter steps.
  const plain = (await call('alice', 'GET', `/api/projects/${jobs.find((j) => j.name === 'UPS 8157').id}`)).body;
  assert.ok(plain.tasks.length > 0 && !plain.tasks.some((t) => t.title === 'Electrical Plans'));
  assert.deepEqual((await call('alice', 'POST', '/api/monday/import', { boardId: '77' })).body, { added: 0, duplicates: 3 });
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
