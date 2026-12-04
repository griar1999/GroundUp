// Copies of job files in the company's Dropbox (src/services/dropbox.js, 0031):
// only with Dropbox connected and the switch on, once per file, into
// /Metivo/<job>/<folder>/, never client files, never another company's, and a
// Dropbox failure never fails the upload.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { memoryStorage } from '../src/services/storage.js';
import { createConnectors } from '../src/services/connections.js';
import { copyAll, pathPart } from '../src/services/dropbox.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const PDF = new TextEncoder().encode('%PDF-1.4 plans');

async function setup() {
  const sent = [];
  const box = { down: false };
  const fakeDropbox = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/files/upload')) {
      if (box.down) return new Response('{}', { status: 500 });
      const arg = JSON.parse(init.headers['dropbox-api-arg']);
      sent.push({ ...arg, size: init.body.length, raw: init.headers['dropbox-api-arg'] });
      return new Response(JSON.stringify({ path_display: arg.path }), { status: 200 });
    }
    if (u.includes('get_current_account')) return new Response(JSON.stringify({ name: { display_name: 'Tectura' } }), { status: 200 });
    return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r' }), { status: 200 });
  };
  const db = await freshDb();
  const files = memoryStorage();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, DROPBOX_CLIENT_ID: 'id', DROPBOX_CLIENT_SECRET: 'secret' }, fakeDropbox);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob') }, { files, connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626: Café / Remodel', clientName: 'UPS Store' })).body;
  const jobB = (await call('bob', 'POST', '/api/projects', { name: 'Beta job' })).body;
  const put = async (user, base, folder, name = 'a.pdf') => (await app.request(`${base}/files?folder=${folder}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-test-user': user, 'content-type': 'application/octet-stream' }, body: PDF })).status;
  const connect = async (user) => {
    const state = new URL((await call(user, 'POST', '/api/connections/dropbox/connect')).body.url).searchParams.get('state');
    await app.request(`/api/connections/callback?state=${state}&code=good`, { headers: { 'x-test-user': user } });
  };
  return { db, files, connectors, call, put, connect, job, jobB, sent, box };
}

test('a path part is safe for Dropbox', () => {
  assert.equal(pathPart('UPS 6626: Café / Remodel.'), 'UPS 6626 Café Remodel');
  assert.equal(pathPart('  ..  '), 'Untitled');
});

test('job files are copied once the switch is on, once each, and only this company', async () => {
  const { db, files, connectors, call, put, connect, job, jobB, sent } = await setup();
  await connect('alice');
  // Connected but not switched on: nothing leaves.
  assert.equal(await put('alice', `/api/projects/${job.id}`, 'plans', 'early.pdf'), 200);
  assert.equal(sent.length, 0);
  await call('alice', 'PUT', '/api/connections/dropbox', { bidFolder: '', copyJobFiles: true });
  // The next upload takes the waiting file along.
  assert.equal(await put('alice', `/api/projects/${job.id}`, 'contracts', 'Signed contract.pdf'), 200);
  assert.deepEqual(sent.map((s) => s.path), ['/Metivo/UPS 6626 Café Remodel/Plans/early.pdf', '/Metivo/UPS 6626 Café Remodel/Contracts/Signed contract.pdf']);
  assert.ok(sent.every((s) => s.mode === 'add' && s.autorename === true && s.size === PDF.length), 'never overwrites');
  assert.ok(/^[\x20-\x7e]*$/.test(sent[0].raw), 'the header is plain ASCII');
  // Client files stay in Metivo; another company's uploads go nowhere.
  const client = (await call('alice', 'GET', '/api/clients')).body[0];
  assert.equal(await put('alice', `/api/clients/${client.id}`, 'w9', 'w9.pdf'), 200);
  assert.equal(await put('bob', `/api/projects/${jobB.id}`, 'plans'), 200);
  assert.equal(await copyAll({ db, connectors, files }), 0);
  assert.equal(sent.length, 2);
  assert.deepEqual((await call('alice', 'GET', '/api/dropbox')).body, { copied: 2, waiting: 0, error: null });
  assert.equal((await call('bob', 'GET', '/api/dropbox')).body.copied, 0);
});

test('Dropbox being down does not fail the upload; the daily run catches up', async () => {
  const { db, files, connectors, call, put, connect, job, sent, box } = await setup();
  await connect('alice');
  await call('alice', 'PUT', '/api/connections/dropbox', { bidFolder: '', copyJobFiles: true });
  box.down = true;
  assert.equal(await put('alice', `/api/projects/${job.id}`, 'photos', 'site.pdf'), 200);
  const waiting = (await call('alice', 'GET', '/api/dropbox')).body;
  assert.deepEqual([waiting.copied, waiting.waiting], [0, 1]);
  assert.match(waiting.error, /Dropbox/);
  box.down = false;
  assert.equal(await copyAll({ db, connectors, files }), 1);
  assert.deepEqual((await call('alice', 'GET', '/api/dropbox')).body, { copied: 1, waiting: 0, error: null });
  assert.equal(sent.length, 1);
});
