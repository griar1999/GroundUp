// Folders of files on a job and on a client (src/services/files.js, 0026):
// who sees, adds to and removes from each folder, that another company can
// reach none of it, and that the bytes live in storage under the company's prefix.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { memoryStorage } from '../src/services/storage.js';

const PDF = new TextEncoder().encode('%PDF-1.4 plans');

async function setup() {
  const db = await freshDb();
  const files = memoryStorage();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), gina: person('gina'), carl: person('carl') }, { files });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const jobA = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'UPS Store' })).body;
  const jobB = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars' })).body;
  const crew = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: crew.token });
  const guest = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'gina@example.com', role: 'guest', projectId: jobA.id })).body;
  await call('gina', 'POST', '/api/invitations/accept', { token: guest.token });
  // Uploads are raw bytes, with the folder and name in the address.
  const put = async (user, base, folder, name = 'a.pdf', bytes = PDF) => {
    const res = await app.request(`${base}/files?folder=${folder}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-test-user': user, 'content-type': 'application/octet-stream' }, body: bytes });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { db, app, files, call, put, jobA, jobB };
}

test('job folders: everyone on the job shares plans and photos, money folders stay with money people, crew never delete', async () => {
  const { db, files, call, put, jobA, jobB } = await setup();
  const base = `/api/projects/${jobA.id}`;
  const plan = (await put('alice', base, 'plans', 'Floor plan.pdf')).body;
  assert.deepEqual([plan.folder, plan.fileName, plan.mime, plan.addedBy], ['plans', 'Floor plan.pdf', 'application/pdf', 'alice']);
  const bid = (await put('alice', base, 'bids', 'Flooring bid.pdf')).body;
  const other = (await put('alice', base, 'other', 'Notes.pdf')).body;
  const company = (await call('alice', 'GET', '/api/me')).body.current.companyId;
  assert.ok(files.objects.has(`${company}/${jobA.id}/${plan.id}`));

  // Crew and the outside collaborator see and add plans, permits and photos only.
  for (const who of ['carl', 'gina']) {
    assert.deepEqual((await call(who, 'GET', `${base}/files`)).body.map((f) => f.fileName), ['Floor plan.pdf'], who);
    assert.equal((await call(who, 'GET', `/api/files/${plan.id}/file`)).body, '%PDF-1.4 plans');
    assert.equal((await call(who, 'GET', `/api/files/${bid.id}/file`)).status, 404);
    assert.equal((await call(who, 'GET', `/api/files/${other.id}/file`)).status, 404);
    assert.equal((await put(who, base, 'bids')).status, 403);
    assert.equal((await put(who, base, 'contracts')).status, 403);
    assert.equal((await put(who, base, 'other')).status, 403);
    assert.equal((await call(who, 'DELETE', `/api/files/${plan.id}`)).status, 403);
  }
  const photo = (await put('carl', base, 'photos', 'Slab.pdf')).body;
  assert.equal(photo.addedBy, 'carl');
  assert.equal((await put('gina', base, 'permits', 'Permit.pdf')).status, 200);
  // The collaborator is on one job only.
  assert.equal((await put('gina', `/api/projects/${jobB.id}`, 'photos')).status, 404);
  assert.equal((await call('gina', 'GET', `/api/projects/${jobB.id}/files`)).status, 404);
  // The database itself refuses a crew member's delete, whatever the route allows.
  assert.equal((await call('carl', 'DELETE', `/api/files/${photo.id}`)).status, 403);

  // Another company reaches nothing.
  assert.equal((await call('bob', 'GET', `${base}/files`)).status, 404);
  assert.equal((await call('bob', 'GET', `/api/files/${plan.id}/file`)).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/files/${plan.id}`)).status, 404);
  assert.equal((await put('bob', base, 'plans')).status, 404);

  // Only known file types and folders.
  assert.equal((await put('alice', base, 'plans', 'x.exe', new TextEncoder().encode('MZ not allowed'))).status, 400);
  assert.equal((await put('alice', base, 'w9')).status, 400);

  const before = files.objects.size;
  assert.equal((await call('alice', 'DELETE', `/api/files/${plan.id}`)).status, 204);
  assert.equal(files.objects.size, before - 1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM files WHERE id = $1', [plan.id])).rows[0].n, 0);
});

test('client files are for money people; job counts follow what each person may see', async () => {
  const { call, put, jobA } = await setup();
  await put('alice', `/api/projects/${jobA.id}`, 'plans');
  await put('alice', `/api/projects/${jobA.id}`, 'bids');
  const client = (await call('alice', 'GET', '/api/clients')).body[0];
  const base = `/api/clients/${client.id}`;
  const w9 = (await put('alice', base, 'w9', 'W-9.pdf')).body;
  assert.equal(w9.folder, 'w9');
  assert.equal((await put('alice', base, 'plans')).status, 400);
  const seen = (await call('alice', 'GET', `${base}/files`)).body;
  assert.deepEqual(seen.files.map((f) => f.fileName), ['W-9.pdf']);
  assert.deepEqual(seen.jobs.map((j) => [j.name, j.folder, j.n]).sort(), [['UPS 6626', 'bids', 1], ['UPS 6626', 'plans', 1]]);

  // A project manager runs jobs but does not see money.
  const { body: inv } = await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'bob@example.com', role: 'pm' });
  await call('bob', 'POST', '/api/invitations/accept', { token: inv.token });
  const alpha = (await call('alice', 'GET', '/api/me')).body.current.companyId;
  const asPm = { 'x-company-id': alpha };
  const pm = (await call('bob', 'GET', `${base}/files`, undefined, asPm)).body;
  assert.deepEqual(pm.files, []);
  assert.deepEqual(pm.jobs.map((j) => [j.folder, j.n]), [['plans', 1]]);
  assert.equal((await call('bob', 'GET', `/api/files/${w9.id}/file`, undefined, asPm)).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/files/${w9.id}`, undefined, asPm)).status, 404);
  // Crew have no way in at all.
  assert.equal((await call('carl', 'GET', `${base}/files`)).status, 403);
  assert.equal((await put('carl', base, 'w9')).status, 403);
});

test('photo previews: kept beside the photo, first one stays, only small JPEG or WebP, gone with the photo', async () => {
  const { app, files, put, jobA } = await setup();
  const base = `/api/projects/${jobA.id}`;
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const photo = (await put('alice', base, 'photos', 'IMG_9712.jpg', JPEG)).body;
  const pdf = (await put('alice', base, 'plans', 'a.pdf')).body;
  const send = (user, id, method, body) => app.request(`/api/files/${id}/thumb`, { method, headers: { 'x-test-user': user, 'content-type': 'application/octet-stream' }, body });
  assert.equal((await send('alice', photo.id, 'GET')).status, 404, 'no preview yet');
  const webp = new Uint8Array([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WEBP'), 9, 9]);
  assert.equal((await send('carl', photo.id, 'PUT', webp)).status, 200, 'anyone who sees the photo may save its first preview');
  const got = await send('alice', photo.id, 'GET');
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/webp');
  assert.match(got.headers.get('cache-control'), /private, max-age=2592000/);
  assert.equal((await (await send('alice', photo.id, 'PUT', JPEG)).json()).kept, true, 'a later preview does not replace the first');
  assert.equal((await send('alice', photo.id, 'GET')).headers.get('content-type'), 'image/webp');
  assert.equal((await send('alice', pdf.id, 'PUT', JPEG)).status, 404, 'only photos have previews');
  const other = (await put('alice', base, 'photos', 'b.jpg', JPEG)).body;
  assert.equal((await send('alice', other.id, 'PUT', new TextEncoder().encode('<svg/>'))).status, 400, 'only JPEG or WebP');
  assert.equal((await send('alice', other.id, 'PUT', new Uint8Array(300 * 1024 + 1).fill(0xff))).status, 400, 'at most 300 KB');
  assert.equal((await send('bob', photo.id, 'GET')).status, 404, 'another company cannot see it');
  const keys = () => [...files.objects.keys()].filter((k) => k.endsWith(`${photo.id}.thumb`));
  assert.equal(keys().length, 1);
  await app.request(`/api/files/${photo.id}`, { method: 'DELETE', headers: { 'x-test-user': 'alice' } });
  assert.equal(keys().length, 0, 'removed with the photo');
});
