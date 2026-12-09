// File labels on a job (src/services/files.js, 0052): the company's own coloured labels, several per file; who
// sees a file follows the strictest of its labels; crew add with open labels only and never relabel; changing a
// label's access applies to its files; deleting a label never loosens access; another company's labels are refused.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { memoryStorage } from '../src/services/storage.js';

const PDF = new TextEncoder().encode('%PDF-1.4 labels');

async function setup() {
  const db = await freshDb();
  const files = memoryStorage();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') }, { files });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6718' })).body;
  const crew = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: crew.token });
  const put = async (user, labels, name = 'a.pdf') => {
    const res = await app.request(`/api/projects/${job.id}/files?labels=${labels.join(',')}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-test-user': user, 'content-type': 'application/octet-stream' }, body: PDF });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const labels = Object.fromEntries((await call('alice', 'GET', '/api/file-labels')).body.map((l) => [l.name, l]));
  return { call, put, job, labels };
}

test('a company starts with its old folders as labels, plus Invoices', async () => {
  const { labels } = await setup();
  assert.deepEqual(Object.keys(labels), ['Plans', 'Permits', 'Site photos', 'Bids', 'Contracts', 'Invoices', 'Other']);
  assert.deepEqual([labels.Permits.access, labels.Contracts.access, labels.Other.access], ['job', 'money', 'office']);
});

test('several labels per file; the strictest decides who sees it; crew cannot relabel or add money files', async () => {
  const { call, put, job, labels } = await setup();
  const both = (await put('alice', [labels.Permits.id, labels.Invoices.id], 'Fees.xlsx.pdf')).body;
  assert.deepEqual([both.access, both.labelIds.length], ['money', 2]);
  const permit = (await put('alice', [labels.Permits.id], 'Permit.pdf')).body;
  const seen = async (who) => (await call(who, 'GET', `/api/projects/${job.id}/files`)).body.map((f) => f.fileName);
  assert.deepEqual(await seen('carl'), ['Permit.pdf'], 'crew sees only open files');
  assert.equal((await put('carl', [labels.Contracts.id])).status, 403, 'crew cannot add a money file');
  assert.equal((await put('carl', [labels['Site photos'].id], 'Slab.pdf')).status, 200);
  assert.equal((await call('carl', 'PUT', `/api/files/${permit.id}/labels`, { labelIds: [labels.Plans.id] })).status, 403, 'crew cannot relabel');
  // Relabelling to money hides it from crew at once; back to open shows it again.
  assert.equal((await call('alice', 'PUT', `/api/files/${permit.id}/labels`, { labelIds: [labels.Contracts.id] })).body.access, 'money');
  assert.ok(!(await seen('carl')).includes('Permit.pdf'));
  assert.equal((await call('alice', 'PUT', `/api/files/${permit.id}/labels`, { labelIds: [labels.Permits.id] })).body.access, 'job');
  assert.equal((await call('alice', 'PUT', `/api/files/${permit.id}/labels`, { labelIds: [] })).status, 400, 'a file keeps at least one label');
});

test('labels are managed in Settings: colours from the palette, access applies to files, deleting never loosens', async () => {
  const { call, put, labels } = await setup();
  const warranty = (await call('alice', 'POST', '/api/file-labels', { name: 'Warranty', color: '#188038', access: 'job' })).body;
  assert.equal(warranty.name, 'Warranty');
  assert.equal((await call('alice', 'POST', '/api/file-labels', { name: 'warranty ', color: '#188038' })).status, 400, 'names are unique');
  assert.equal((await call('alice', 'POST', '/api/file-labels', { name: 'Odd', color: '#123456' })).status, 400, 'palette colours only');
  assert.equal((await call('carl', 'POST', '/api/file-labels', { name: 'Mine', color: '#188038' })).status, 403, 'crew cannot add labels');
  const f = (await put('alice', [warranty.id], 'Roof warranty.pdf')).body;
  assert.equal(f.access, 'job');
  // Hiding the label from crew applies to its file straight away.
  await call('alice', 'PATCH', `/api/file-labels/${warranty.id}`, { access: 'office', color: '#d01884', name: 'Warranties' });
  const after = (await call('alice', 'GET', `/api/projects/${f.projectId}/files`)).body.find((x) => x.id === f.id);
  assert.equal(after.access, 'office');
  // Deleting the label leaves the file as private as it was.
  assert.equal((await call('alice', 'DELETE', `/api/file-labels/${warranty.id}`)).status, 204);
  const kept = (await call('alice', 'GET', `/api/projects/${f.projectId}/files`)).body.find((x) => x.id === f.id);
  assert.deepEqual([kept.access, kept.labelIds], ['office', []]);
  assert.ok(!(await call('carl', 'GET', `/api/projects/${f.projectId}/files`)).body.some((x) => x.id === f.id));
  // Another company's labels cannot be used or changed.
  const beta = (await call('bob', 'GET', '/api/file-labels')).body[0];
  assert.equal((await put('alice', [beta.id])).status, 400);
  assert.equal((await call('alice', 'PATCH', `/api/file-labels/${beta.id}`, { name: 'Taken' })).status, 404);
  assert.ok(labels.Plans);
});
