// Dropbox and a job's files both ways (src/services/dropbox.js, 0069): browsing the company Dropbox (people who run
// jobs only), bringing chosen files into a job once, tying a job to its own Dropbox folder (its files come in, sorted by
// sub-folder into the company's labels; later additions come in on Sync), and Tectura's new job files going into that
// folder (straight in, no sub-folders), never sent back when they came from Dropbox; finding every job's folder under
// the company's jobs folder and linking them at once; a linked folder followed when it moves (0081). Dropbox is a
// stand-in here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { memoryStorage } from '../src/services/storage.js';
import { createConnectors } from '../src/services/connections.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const PDF = new TextEncoder().encode('%PDF-1.4 plans');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

/** A small Dropbox: files by path, each with an id; list_folder pages and a cursor that sees later additions. */
function fakeDropbox() {
  const tree = new Map();
  let n = 0;
  const add = (path, bytes) => tree.set(path, { id: `id:${++n}`, bytes });
  const sent = [];
  let seenUpTo = 0;
  // Folders have ids of their own that stay the same when a folder moves, as in Dropbox.
  const folderIds = new Map();
  let f = 0;
  const folderId = (path) => { const k = path.toLowerCase(); if (!folderIds.has(k)) folderIds.set(k, `id:f${++f}`); return folderIds.get(k); };
  const isFolder = (path) => [...tree.keys()].some((p) => p.toLowerCase().startsWith(`${path.toLowerCase()}/`));
  const move = (from, to) => {
    for (const [path, v] of [...tree]) if (path.toLowerCase().startsWith(`${from.toLowerCase()}/`)) { tree.delete(path); tree.set(to + path.slice(from.length), v); }
    for (const [k, id] of [...folderIds]) if (k === from.toLowerCase() || k.startsWith(`${from.toLowerCase()}/`)) { folderIds.delete(k); folderIds.set(to.toLowerCase() + k.slice(from.length), id); }
  };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (u.endsWith('/oauth2/token')) return json({ access_token: 'a', refresh_token: 'r' });
    if (u.includes('get_current_account')) return json({ name: { display_name: 'Elite' } });
    const entriesUnder = (base, recursive) => {
      const low = base.toLowerCase();
      const out = new Map();
      for (const [path, f] of tree) {
        if (!path.toLowerCase().startsWith(`${low}/`)) continue;
        const rest = path.slice(base.length + 1).split('/');
        if (rest.length === 1 || recursive) out.set(path, { '.tag': 'file', name: rest.at(-1), path_display: path, path_lower: path.toLowerCase(), id: f.id, size: f.bytes.length });
        if (rest.length > 1) { const folder = `${base}/${rest[0]}`; out.set(folder, { '.tag': 'folder', name: rest[0], path_display: folder, path_lower: folder.toLowerCase(), id: folderId(folder) }); }
      }
      return [...out.values()];
    };
    if (u.endsWith('/files/list_folder')) {
      const body = JSON.parse(init.body);
      const base = body.path;
      if (base && ![...tree.keys()].some((p) => p.toLowerCase().startsWith(`${base.toLowerCase()}/`))) return json({ error_summary: 'path/not_found/' }, 409);
      seenUpTo = n;
      return json({ entries: entriesUnder(base, body.recursive), cursor: `c:${base}:${n}`, has_more: false });
    }
    if (u.endsWith('/files/list_folder/continue')) {
      const [, base, since] = JSON.parse(init.body).cursor.split(':');
      const fresh = entriesUnder(base, true).filter((e) => e['.tag'] === 'file' && Number(e.id.slice(3)) > Number(since));
      return json({ entries: fresh, cursor: `c:${base}:${n}`, has_more: false });
    }
    if (u.endsWith('/files/get_metadata')) {
      const want = JSON.parse(init.body).path;
      const byId = want.startsWith('id:f') ? [...folderIds].find(([, id]) => id === want)?.[0] : null;
      const lower = byId ?? want.toLowerCase();
      const path = [...tree.keys()].map((p) => p.slice(0, lower.length)).find((p) => p.toLowerCase() === lower && isFolder(p));
      if (!path) return json({ error_summary: 'path/not_found/' }, 409);
      return json({ '.tag': 'folder', name: path.split('/').at(-1), path_display: path, path_lower: path.toLowerCase(), id: folderId(path) });
    }
    if (u.endsWith('/files/download')) {
      const want = JSON.parse(init.headers['dropbox-api-arg']).path;
      const hit = [...tree.entries()].find(([path, f]) => f.id === want || path === want);
      return hit ? new Response(hit[1].bytes, { status: 200 }) : json({}, 409);
    }
    if (u.endsWith('/files/upload')) {
      const arg = JSON.parse(init.headers['dropbox-api-arg']);
      sent.push(arg.path);
      add(arg.path, init.body);
      return json({ path_display: arg.path, id: tree.get(arg.path).id });
    }
    return json({}, 404);
  };
  return { add, sent, fetchFn, tree, move, seen: () => seenUpTo };
}

async function setup() {
  const box = fakeDropbox();
  box.add('/Jobs/UPS 8157/Plans/A1 Floor plan.pdf', PDF);
  box.add('/Jobs/UPS 8157/Permits/Building permit.pdf', PDF);
  box.add('/Jobs/UPS 8157/Photos/Site.jpg', JPEG);
  box.add('/Jobs/UPS 8157/notes.txt', new TextEncoder().encode('call the city'));
  const db = await freshDb();
  const files = memoryStorage();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, DROPBOX_CLIENT_ID: 'id', DROPBOX_CLIENT_SECRET: 'secret' }, box.fetchFn);
  const { app, call } = testApp(db, { alice: person('alice'), carl: person('carl') }, { files, connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8157' })).body;
  const state = new URL((await call('alice', 'POST', '/api/connections/dropbox/connect')).body.url).searchParams.get('state');
  await app.request(`/api/connections/callback?state=${state}&code=good`, { headers: { 'x-test-user': 'alice' } });
  const labels = (await call('alice', 'GET', '/api/file-labels')).body;
  const jobFiles = async () => (await call('alice', 'GET', `/api/projects/${job.id}/files`)).body;
  return { box, call, app, job, labels, jobFiles };
}

test('browse a Dropbox folder and bring chosen files into a job, once each; crew cannot browse', async () => {
  const { call, job, labels, jobFiles } = await setup();
  const at = (await call('alice', 'GET', `/api/dropbox/browse?path=${encodeURIComponent('/Jobs/UPS 8157')}`)).body;
  assert.deepEqual(at.folders.map((f) => f.name), ['Permits', 'Photos', 'Plans']);
  assert.deepEqual(at.files.map((f) => [f.name, f.addable]), [['notes.txt', false]]);
  assert.equal(at.parent, '/Jobs');
  assert.equal((await call('carl', 'GET', '/api/dropbox/browse?path=')).status, 403, 'crew do not see the company Dropbox');
  assert.equal((await call('alice', 'GET', '/api/dropbox/browse?path=../x')).status, 400);

  const plans = (await call('alice', 'GET', `/api/dropbox/browse?path=${encodeURIComponent('/Jobs/UPS 8157/Plans')}`)).body.files[0];
  const plansLabel = labels.find((l) => l.name === 'Plans');
  const once = (await call('alice', 'POST', `/api/projects/${job.id}/dropbox/import`, { files: [plans], labelIds: [plansLabel.id] })).body;
  assert.deepEqual([once.added, once.skipped.length], [1, 0]);
  const again = (await call('alice', 'POST', `/api/projects/${job.id}/dropbox/import`, { files: [plans], labelIds: [plansLabel.id] })).body;
  assert.deepEqual([again.added, again.skipped[0].why], [0, 'already in Tectura']);
  const list = await jobFiles();
  assert.equal(list.length, 1);
  assert.equal(list[0].fileName, 'A1 Floor plan.pdf');
});

test('a job tied to its Dropbox folder: files come in sorted by sub-folder, new ones on Sync, and Tectura files go there', async () => {
  const { box, call, app, job, labels, jobFiles } = await setup();
  assert.equal((await call('carl', 'PUT', `/api/projects/${job.id}/dropbox-folder`, { path: '/Jobs/UPS 8157' })).status, 403);
  assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/dropbox-folder`, { path: '/Jobs/UPS 8157 Gone' })).status, 404, 'a folder that is not there');
  assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/dropbox-folder`, { path: '/Jobs' })).status, 400, 'not a folder named for this job (it holds every job)');
  assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/dropbox-folder`, { path: '/Jobs/UPS 6626' })).status, 400, 'another store’s folder');
  const linked = (await call('alice', 'PUT', `/api/projects/${job.id}/dropbox-folder`, { path: '/Jobs/UPS 8157' })).body;
  assert.deepEqual([linked.folder, linked.added], ['/Jobs/UPS 8157', 3], 'the three job files come in; the .txt does not');
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}`)).body.dropboxFolder, '/Jobs/UPS 8157');
  const byName = Object.fromEntries((await jobFiles()).map((f) => [f.fileName, f]));
  assert.ok(byName['Building permit.pdf'] && byName['Site.jpg'] && byName['A1 Floor plan.pdf']);
  assert.equal(byName['Building permit.pdf'].folder, 'permits', 'sorted by its sub-folder');
  assert.equal(byName['Site.jpg'].folder, 'photos');

  // Copying on: what came from Dropbox is not sent back; a file added in Tectura goes straight into the job's folder.
  await call('alice', 'PUT', '/api/connections/dropbox', { bidFolder: '', copyJobFiles: true });
  const plansLabel = labels.find((l) => l.name === 'Plans');
  const up = await app.request(`/api/projects/${job.id}/files?labels=${plansLabel.id}&name=${encodeURIComponent('A2 Electrical.pdf')}`, { method: 'POST', headers: { 'x-test-user': 'alice', 'content-type': 'application/octet-stream' }, body: PDF });
  assert.equal(up.status, 200);
  assert.deepEqual(box.sent, ['/Jobs/UPS 8157/A2 Electrical.pdf']);

  // Something added in Dropbox later comes in on Sync; the file Tectura put there does not come back.
  box.add('/Jobs/UPS 8157/Permits/Fire permit.pdf', PDF);
  const synced = (await call('alice', 'POST', `/api/projects/${job.id}/dropbox/sync`)).body;
  assert.equal(synced.added, 1);
  const names = (await jobFiles()).map((f) => f.fileName).sort();
  assert.deepEqual(names, ['A1 Floor plan.pdf', 'A2 Electrical.pdf', 'Building permit.pdf', 'Fire permit.pdf', 'Site.jpg']);
  assert.equal((await jobFiles()).find((f) => f.fileName === 'Fire permit.pdf').folder, 'permits');

  // Untied: nothing more comes in.
  assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/dropbox-folder`, { path: '' })).body.folder, null);
  box.add('/Jobs/UPS 8157/Plans/A3.pdf', PDF);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/dropbox/sync`)).body.added, 0);
});

test('find every job folder under the jobs folder, link them at once, and follow a folder that moves', async () => {
  const { box, call, app, job, jobFiles } = await setup();
  box.add('/Ventures/Tectura/UPS Stores/Approved/UPS 8157 - Tucson/Plans/Floor.pdf', PDF);
  box.add('/Ventures/Tectura/UPS Stores/Approved/UPS 8157 - Tucson/Quote.pdf', PDF);
  box.add('/Ventures/Tectura/UPS Stores/Completed/UPS 6626 Mesa/Final.pdf', PDF);
  box.add('/Ventures/Tectura/UPS Stores/Completed/UPS 9999 Other/x.pdf', PDF);
  const done = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626 Café Remodel' })).body;
  await call('alice', 'POST', '/api/projects', { name: 'Office cleanup' });

  assert.equal((await call('carl', 'GET', '/api/dropbox/job-folders')).status, 403, 'crew cannot');
  const found = (await call('alice', 'GET', '/api/dropbox/job-folders')).body;
  assert.equal(found.root, '/Ventures/Tectura');
  assert.deepEqual(found.jobs.map((j) => [j.name, j.folders.map((f) => [f.name, f.where])]), [
    ['UPS 6626 Café Remodel', [['UPS 6626 Mesa', 'UPS Stores / Completed']]],
    ['UPS 8157', [['UPS 8157 - Tucson', 'UPS Stores / Approved']]],
  ]);
  assert.equal(found.unmatched, 1, 'a folder with no job');

  const links = found.jobs.map((j) => ({ jobId: j.id, path: j.folders[0].path }));
  assert.deepEqual((await call('alice', 'POST', '/api/dropbox/job-folders', { links })).body, { linked: 2 });
  const synced = (await call('alice', 'POST', `/api/projects/${job.id}/dropbox/sync`)).body;
  assert.deepEqual([synced.added, synced.more], [2, false]);
  assert.equal((await call('alice', 'POST', `/api/projects/${done.id}/dropbox/sync`)).body.added, 1);

  // The job is finished and its folder moves to Completed: the link follows, and new files still come in.
  box.move('/Ventures/Tectura/UPS Stores/Approved/UPS 8157 - Tucson', '/Ventures/Tectura/UPS Stores/Completed/UPS 8157 - Tucson');
  box.add('/Ventures/Tectura/UPS Stores/Completed/UPS 8157 - Tucson/Closeout.pdf', PDF);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/dropbox/sync`)).body.added, 1, 'only the new file');
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}`)).body.dropboxFolder, '/Ventures/Tectura/UPS Stores/Completed/UPS 8157 - Tucson');
  assert.deepEqual((await jobFiles()).map((f) => f.fileName).sort(), ['Closeout.pdf', 'Floor.pdf', 'Quote.pdf']);

  // Copies follow the folder too.
  await call('alice', 'PUT', '/api/connections/dropbox', { bidFolder: '', copyJobFiles: true });
  const up = await app.request(`/api/projects/${job.id}/files?folder=plans&name=${encodeURIComponent('Punch list.pdf')}`, { method: 'POST', headers: { 'x-test-user': 'alice', 'content-type': 'application/octet-stream' }, body: PDF });
  assert.equal(up.status, 200);
  assert.ok(box.sent.includes('/Ventures/Tectura/UPS Stores/Completed/UPS 8157 - Tucson/Punch list.pdf'));
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/dropbox/sync`)).body.added, 0, 'the copy never comes back');
});
