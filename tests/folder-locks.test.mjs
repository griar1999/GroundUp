// tests/folder-locks.test.mjs
// A job's Files tab tools (src/services/jobfiles.js, migration 0082): locked folders that only owners and office
// managers see (not project managers, whatever their permissions), files that come in later into a locked folder
// locked too, Dropbox listings and imports refusing locked folders to others; ticked files moved into a Dropbox folder
// (moved when Dropbox has them, else copied there); and ticked files e-mailed as attachments from the sender's own
// Gmail, one message per person. Dropbox and Google are stand-ins. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { memoryStorage } from '../src/services/storage.js';
import { createConnectors } from '../src/services/connections.js';
import { fakeDropbox } from './fake-dropbox.mjs';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const PDF = new TextEncoder().encode('%PDF-1.4 plans');

async function setup() {
  const box = fakeDropbox();
  box.add('/Jobs/UPS 8157/Plans/A1 Floor plan.pdf', PDF);
  box.add('/Jobs/UPS 8157/Contract/Bid.pdf', PDF);
  box.add('/Jobs/UPS 8157/Contract/Signed/Contract.pdf', PDF);
  const sent = [];
  const google = async (url, init) => {
    const u = String(url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.includes('/messages/send')) { sent.push(atob(JSON.parse(init.body).raw.replace(/-/g, '+').replace(/_/g, '/'))); return json({ id: 'm', threadId: 't' }); }
    if (u.includes('userinfo')) return json({ email: 'alice@example.com' });
    if (u.includes('/threads')) return json({ threads: [] });
    if (u.includes('/profile')) return json({ historyId: '1' });
    return json({ access_token: 'a', refresh_token: 'r', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify' });
  };
  const fetchFn = (url, init) => (/dropbox/.test(String(url)) ? box.fetchFn(url, init) : google(url, init));
  const db = await freshDb();
  const files = memoryStorage();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, DROPBOX_CLIENT_ID: 'id', DROPBOX_CLIENT_SECRET: 'secret', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, fetchFn);
  const { app, call } = testApp(db, { alice: person('alice'), olga: person('olga'), pam: person('pam') }, { files, connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  for (const [who, role] of [['olga', 'office'], ['pam', 'pm']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8157' })).body;
  const connect = async (provider) => {
    const state = new URL((await call('alice', 'POST', `/api/connections/${provider}/connect`)).body.url).searchParams.get('state');
    await app.request(`/api/connections/callback?state=${state}&code=good`, { headers: { 'x-test-user': 'alice' } });
  };
  await connect('dropbox');
  await call('alice', 'PUT', `/api/projects/${job.id}/dropbox-folder`, { path: '/Jobs/UPS 8157' });
  const names = async (who) => (await call(who, 'GET', `/api/projects/${job.id}/files`)).body.map((f) => f.fileName).sort();
  const byName = async (name) => (await call('alice', 'GET', `/api/projects/${job.id}/files`)).body.find((f) => f.fileName === name);
  return { box, app, call, job, names, byName, connect, sent };
}

test('a locked folder: owners and office managers only, files that come in later too, Dropbox refused to others', async () => {
  const { box, call, job, names, byName } = await setup();
  const all = ['A1 Floor plan.pdf', 'Bid.pdf', 'Contract.pdf'];
  assert.deepEqual(await names('pam'), all, 'nothing locked yet');
  assert.deepEqual((await call('pam', 'GET', `/api/projects/${job.id}/folder-locks`)).body, { canLock: false, locks: [] });
  assert.equal((await call('pam', 'PUT', `/api/projects/${job.id}/folder-locks`, { folder: 'Contract', locked: true })).status, 403, 'a PM cannot lock');
  assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/folder-locks`, { folder: '../x', locked: true })).status, 400);

  const locked = (await call('alice', 'PUT', `/api/projects/${job.id}/folder-locks`, { folder: 'Contract', locked: true })).body;
  assert.deepEqual(locked, { canLock: true, locks: ['contract'] });
  assert.deepEqual(await names('alice'), all);
  assert.deepEqual(await names('olga'), all, 'the office manager sees it');
  assert.deepEqual(await names('pam'), ['A1 Floor plan.pdf'], 'the PM does not, sub-folders included');
  const bid = await byName('Bid.pdf');
  assert.equal((await call('pam', 'GET', `/api/files/${bid.id}/file`)).status, 404, 'nor by opening it directly');
  assert.equal((await call('pam', 'DELETE', `/api/files/${bid.id}`)).status === 200, false, 'nor delete it');
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/folder-locks`)).body.locks[0], 'contract');

  // Dropbox: the locked folder is left out of the PM's listing, cannot be opened, and its files are not brought in.
  const top = (await call('pam', 'GET', `/api/dropbox/browse?path=${encodeURIComponent('/Jobs/UPS 8157')}`)).body;
  assert.deepEqual(top.folders.map((f) => f.name), ['Plans']);
  assert.deepEqual((await call('alice', 'GET', `/api/dropbox/browse?path=${encodeURIComponent('/Jobs/UPS 8157')}`)).body.folders.map((f) => f.name), ['Contract', 'Plans']);
  assert.equal((await call('pam', 'GET', `/api/dropbox/browse?path=${encodeURIComponent('/Jobs/UPS 8157/contract/Signed')}`)).status, 403);

  // Added in Dropbox later: locked as it comes in.
  box.add('/Jobs/UPS 8157/Contract/Change order 1.pdf', PDF);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/dropbox/sync`)).body.added, 1);
  assert.deepEqual(await names('pam'), ['A1 Floor plan.pdf']);
  assert.equal((await names('olga')).length, 4);

  // Unlocked: everyone sees it again.
  await call('alice', 'PUT', `/api/projects/${job.id}/folder-locks`, { folder: 'contract', locked: false });
  assert.equal((await names('pam')).length, 4);
});

test('Move to folder: a loose file is saved into the Dropbox folder, a Dropbox file moved; into a locked folder only by owner/office', async () => {
  const { box, app, call, job, byName } = await setup();
  const up = await app.request(`/api/projects/${job.id}/files?folder=plans&name=${encodeURIComponent('Punch list.pdf')}`, { method: 'POST', headers: { 'x-test-user': 'alice', 'content-type': 'application/octet-stream' }, body: PDF });
  assert.equal(up.status, 200);
  const loose = await byName('Punch list.pdf');
  assert.equal(loose.dropboxPath ?? null, null, 'not in Dropbox (copying is off)');

  const moved = (await call('pam', 'POST', `/api/projects/${job.id}/files/move`, { fileIds: [loose.id], folder: 'Plans' })).body;
  assert.equal(moved.moved, 1);
  assert.ok(box.tree.has('/Jobs/UPS 8157/Plans/Punch list.pdf'), 'a copy saved in Dropbox');
  assert.equal((await byName('Punch list.pdf')).dropboxPath, '/Jobs/UPS 8157/Plans/Punch list.pdf');
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/dropbox/sync`)).body.added, 0, 'never brought back in');

  // A file Dropbox has is moved there, not copied.
  const plan = await byName('A1 Floor plan.pdf');
  await call('alice', 'PUT', `/api/projects/${job.id}/folder-locks`, { folder: 'Contract', locked: true });
  assert.equal((await call('pam', 'POST', `/api/projects/${job.id}/files/move`, { fileIds: [plan.id], folder: 'Contract' })).status, 403, 'a PM cannot file into a locked folder');
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/files/move`, { fileIds: [plan.id], folder: 'Contract' })).body.moved, 1);
  assert.ok(box.tree.has('/Jobs/UPS 8157/Contract/A1 Floor plan.pdf') && !box.tree.has('/Jobs/UPS 8157/Plans/A1 Floor plan.pdf'));
  assert.ok(!(await call('pam', 'GET', `/api/projects/${job.id}/files`)).body.some((f) => f.fileName === 'A1 Floor plan.pdf'), 'locked once moved in');
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/files/move`, { fileIds: [], folder: 'Plans' })).status, 400);
});

test('Send ticked files: attached, one e-mail per person from the sender’s Gmail; locked files only for owner/office', async () => {
  const { call, job, byName, connect, sent } = await setup();
  const plan = await byName('A1 Floor plan.pdf');
  const bid = await byName('Bid.pdf');
  const ids = [plan.id, bid.id];
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/files/send`, { fileIds: ids, to: ['a@example.com'] })).status, 409, 'Gmail first');
  await connect('gmail');
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/files/send`, { fileIds: ids, to: 'not an address' })).status, 400);
  const tooMany = Array.from({ length: 11 }, (_, i) => `p${i}@example.com`);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/files/send`, { fileIds: ids, to: tooMany })).status, 400, 'at most 10');

  const out = (await call('alice', 'POST', `/api/projects/${job.id}/files/send`, { fileIds: ids, to: 'Tiana <tiana@ups.example>, bob@example.com', note: 'Plans and bid attached.' })).body;
  assert.deepEqual(out, { sent: 2, total: 2 });
  assert.equal(sent.length, 2, 'one message each');
  assert.match(sent[0], /To: tiana@ups\.example/);
  assert.ok(!sent[0].includes('bob@example.com'), 'nobody sees the other recipients');
  // Attachment names travel encoded (=?UTF-8?B?...?=): two attachments, named for the files.
  const attached = [...sent[0].matchAll(/filename="=\?UTF-8\?B\?([^?]+)\?="/g)].map((m) => Buffer.from(m[1], 'base64').toString());
  assert.deepEqual(attached.sort(), ['A1 Floor plan.pdf', 'Bid.pdf']);

  await call('alice', 'PUT', `/api/projects/${job.id}/folder-locks`, { folder: 'Contract', locked: true });
  assert.equal((await call('pam', 'POST', `/api/projects/${job.id}/files/send`, { fileIds: [bid.id], to: 'a@example.com' })).status, 404, 'a PM cannot send a locked file');
  const found = (await call('pam', 'GET', '/api/recipients?q=olga')).body;
  assert.ok(found.some((r) => r.email === 'olga@example.com'), 'suggestions for people who run jobs');
});
