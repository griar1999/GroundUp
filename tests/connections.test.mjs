// Connections (src/services/connections.js, 0027): who may see and connect
// what, that tokens are stored encrypted and never readable by a signed-in
// person's queries, that the sign-in round trip only completes for the person
// who started it, and that one company never sees another's connections.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withTenant } from '../src/db/tenant.js';
import { createConnectors } from '../src/services/connections.js';

// A stand-in for Dropbox: accepts the code "good" and names the account.
const fakeDropbox = async (url) => {
  if (url.includes('oauth2/token')) return new Response(JSON.stringify({ access_token: 'access-abc', refresh_token: 'refresh-xyz' }), { status: 200 });
  if (url.includes('get_current_account')) return new Response(JSON.stringify({ name: { display_name: 'Tectura' } }), { status: 200 });
  return new Response('{}', { status: 200 });
};
const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');

async function setup(env = { CONNECTIONS_KEY: KEY, DROPBOX_CLIENT_ID: 'id', DROPBOX_CLIENT_SECRET: 'secret' }) {
  const db = await freshDb();
  const connectors = createConnectors(env, fakeDropbox);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const back = async (user, query) => { const res = await app.request(`/api/connections/callback?${query}`, { headers: { 'x-test-user': user }, redirect: 'manual' }); return res.headers.get('location'); };
  return { db, call, back, connectors };
}

test('the list is cut to the role; choices are saved per company', async () => {
  const { call } = await setup();
  const all = (await call('alice', 'GET', '/api/connections')).body;
  assert.deepEqual(all.map((c) => c.provider), ['dropbox', 'box', 'gdrive', 'monday', 'gcal', 'gmail', 'quickbooks', 'plaid']);
  assert.deepEqual(all.map((c) => c.available), [true, false, false, false, false, false, false, false]);
  assert.ok(all.every((c) => !c.connected));
  // A project manager only has their own Google Calendar and Gmail; crew have nothing.
  assert.deepEqual((await call('pam', 'GET', '/api/connections')).body.map((c) => c.provider), ['gcal', 'gmail']);
  assert.equal((await call('carl', 'GET', '/api/connections')).status, 403);
  assert.equal((await call('pam', 'PUT', '/api/connections/quickbooks', { invoices: true })).status, 403);
  assert.equal((await call('pam', 'POST', '/api/connections/dropbox/connect')).status, 403);

  assert.equal((await call('alice', 'PUT', '/api/connections/quickbooks', { invoices: true, payments: true, costs: 'yes', other: 1 })).status, 204);
  assert.equal((await call('alice', 'PUT', '/api/connections/dropbox', { bidFolder: 'UPS Bids' })).status, 400);
  await call('alice', 'PUT', '/api/connections/dropbox', { bidFolder: '/UPS Bids/New Plans', copyJobFiles: false });
  await call('alice', 'PUT', '/api/connections/dropbox', { bidFolder: '/UPS Bids/New Plans', copyJobFiles: true });
  const mine = (await call('alice', 'GET', '/api/connections')).body;
  assert.deepEqual(mine.find((c) => c.provider === 'quickbooks').options.map((o) => o.value), [true, true, false]);
  assert.deepEqual(mine.find((c) => c.provider === 'dropbox').options.map((o) => o.value), ['/UPS Bids/New Plans', '', true]);
  // Another company sees none of it.
  assert.ok((await call('bob', 'GET', '/api/connections')).body.every((c) => c.options.every((o) => o.value === false || o.value === '')));
  // Gmail is each person's own.
  await call('pam', 'PUT', '/api/connections/gmail', { showOnJobs: true });
  assert.equal((await call('alice', 'GET', '/api/connections')).body.find((c) => c.provider === 'gmail').options.find((o) => o.key === 'showOnJobs').value, false);
  assert.equal((await call('pam', 'GET', '/api/connections')).body.find((c) => c.provider === 'gmail').options.find((o) => o.key === 'showOnJobs').value, true);
  assert.equal((await call('alice', 'PUT', '/api/connections/nothing', {})).status, 404);
});

test('connecting: only the person who started it, once, and the tokens are sealed', async () => {
  const { db, call, back, connectors } = await setup();
  // A service Metivo is not registered with yet cannot be connected.
  assert.equal((await call('alice', 'POST', '/api/connections/quickbooks/connect')).status, 409);
  const url = new URL((await call('alice', 'POST', '/api/connections/dropbox/connect')).body.url);
  assert.equal(url.origin + url.pathname, 'https://www.dropbox.com/oauth2/authorize');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost/api/connections/callback');
  const state = url.searchParams.get('state');
  // Someone else arriving with the state gets nowhere, and it is used up.
  assert.equal(await back('bob', `state=${state}&code=good`), '/#/settings/connections/failed');
  assert.equal(await back('alice', `state=${state}&code=good`), '/#/settings/connections/failed');
  assert.equal(await back('alice', 'state=made-up&code=good'), '/#/settings/connections/failed');

  const again = new URL((await call('alice', 'POST', '/api/connections/dropbox/connect')).body.url).searchParams.get('state');
  assert.equal(await back('alice', `state=${again}&code=good`), '/#/settings/connections/dropbox');
  const dropbox = (await call('alice', 'GET', '/api/connections')).body[0];
  assert.deepEqual([dropbox.connected, dropbox.accountLabel, dropbox.connectedBy], [true, 'Tectura', 'alice']);
  assert.equal((await call('bob', 'GET', '/api/connections')).body[0].connected, false);

  // Stored encrypted; opens only with the server's key.
  const cipher = (await db.query(`SELECT token_cipher FROM connections WHERE provider = 'dropbox'`)).rows[0].token_cipher;
  assert.ok(!cipher.includes('access-abc') && !cipher.includes('refresh-xyz'));
  assert.deepEqual(await connectors.open(cipher), { accessToken: 'access-abc', refreshToken: 'refresh-xyz' });
  // A signed-in person's queries cannot read the column at all, owner included.
  const alpha = (await call('alice', 'GET', '/api/me')).body.current;
  const ctx = { companyId: alpha.companyId, userId: (await db.query(`SELECT id FROM users WHERE email = 'alice@example.com'`)).rows[0].id, role: 'owner', permissions: alpha.permissions, jobScope: 'all' };
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query('SELECT token_cipher FROM connections')), /permission denied/);

  assert.equal((await call('pam', 'DELETE', '/api/connections/dropbox')).status, 403);
  assert.equal((await call('bob', 'DELETE', '/api/connections/dropbox')).status, 409);
  assert.equal((await call('alice', 'DELETE', '/api/connections/dropbox')).status, 204);
  assert.equal((await call('alice', 'GET', '/api/connections')).body[0].connected, false);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM connections WHERE token_cipher IS NOT NULL`)).rows[0].n, 0);
});

test('QuickBooks: the picked company is kept with the tokens', async () => {
  const seen = [];
  const fakeIntuit = async (url, init) => {
    seen.push(String(url));
    if (String(url).includes('tokens/bearer')) return new Response(JSON.stringify({ access_token: 'qb-access', refresh_token: 'qb-refresh' }), { status: 200 });
    if (String(url).includes('/companyinfo/')) return new Response(JSON.stringify({ CompanyInfo: { CompanyName: 'Tectura, Inc' } }), { status: 200 });
    return new Response('{}', { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, QUICKBOOKS_CLIENT_ID: 'id', QUICKBOOKS_CLIENT_SECRET: 'secret', QUICKBOOKS_ENV: 'sandbox' }, fakeIntuit);
  const { app, call } = testApp(db, { alice: person('alice') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const back = async (query) => (await app.request(`/api/connections/callback?${query}`, { headers: { 'x-test-user': 'alice' }, redirect: 'manual' })).headers.get('location');
  const start = async () => new URL((await call('alice', 'POST', '/api/connections/quickbooks/connect')).body.url);
  const url = await start();
  assert.equal(url.origin + url.pathname, 'https://appcenter.intuit.com/connect/oauth2');
  assert.equal(url.searchParams.get('scope'), 'com.intuit.quickbooks.accounting');
  // Without a company id, or with one that is not a number, nothing is stored.
  assert.equal(await back(`state=${url.searchParams.get('state')}&code=good`), '/#/settings/connections/failed');
  assert.equal(await back(`state=${(await start()).searchParams.get('state')}&code=good&realmId=../x`), '/#/settings/connections/failed');
  assert.equal(await back(`state=${(await start()).searchParams.get('state')}&code=good&realmId=4620816365`), '/#/settings/connections/quickbooks');
  assert.ok(seen.includes('https://sandbox-quickbooks.api.intuit.com/v3/company/4620816365/companyinfo/4620816365'));
  const qb = (await call('alice', 'GET', '/api/connections')).body.find((c) => c.provider === 'quickbooks');
  assert.deepEqual([qb.connected, qb.accountLabel], [true, 'Tectura, Inc']);
  const cipher = (await db.query(`SELECT token_cipher FROM connections WHERE provider = 'quickbooks'`)).rows[0].token_cipher;
  assert.deepEqual(await connectors.open(cipher), { accessToken: 'qb-access', refreshToken: 'qb-refresh', realmId: '4620816365' });
  assert.equal((await call('alice', 'DELETE', '/api/connections/quickbooks')).status, 204);
  assert.ok(seen.includes('https://developer.api.intuit.com/v2/oauth2/tokens/revoke'));
});

test('without the encryption key nothing can be connected', async () => {
  const { call } = await setup({ DROPBOX_CLIENT_ID: 'id', DROPBOX_CLIENT_SECRET: 'secret' });
  assert.equal((await call('alice', 'GET', '/api/connections')).body[0].available, false);
  assert.equal((await call('alice', 'POST', '/api/connections/dropbox/connect')).status, 409);
});

test('only the owner (or someone granted it) connects, re-points or disconnects a company connection; the office cannot', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), olga: person('olga') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'olga@example.com', role: 'office' })).body;
  await call('olga', 'POST', '/api/invitations/accept', { token: inv.token });
  // Dropbox and Google Drive receive contract files, the spreadsheet and QuickBooks fill the money ledgers:
  // whose account that is must not be the office's to choose.
  for (const provider of ['dropbox', 'gdrive', 'quickbooks', 'monday']) {
    assert.equal((await call('olga', 'POST', `/api/connections/${provider}/connect`)).status, 403, `office connecting ${provider}`);
    assert.equal((await call('olga', 'PUT', `/api/connections/${provider}`, { copyJobFiles: true })).status, 403, `office changing ${provider}`);
    assert.equal((await call('olga', 'DELETE', `/api/connections/${provider}`)).status, 403, `office disconnecting ${provider}`);
    assert.notEqual((await call('alice', 'POST', `/api/connections/${provider}/connect`)).status, 403, `owner connecting ${provider}`);
  }
  // A person's own Gmail stays theirs to connect.
  assert.notEqual((await call('olga', 'POST', '/api/connections/gmail/connect')).status, 403);
});
