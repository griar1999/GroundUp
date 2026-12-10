// The plan viewer (public/plan-viewer.js) and its saved sheets (0061; src/services/plan-sheets.js): the measuring
// math (feet and inches, typed lengths, areas, scales), and the scale and marks kept per sheet: read by whoever may
// see the file (crew too), saved only by people who run jobs, checked, and never across companies.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { feetInches, parseLength, measure } from '../public/plan-viewer.js';

test('lengths read and shown in feet and inches; areas in square feet; counts', () => {
  assert.equal(feetInches(12.5), "12' 6\"");
  assert.equal(feetInches(0.99), "1' 0\"", 'rounds up to the next foot, never 12 inches');
  assert.equal(feetInches(7 + 11.6 / 12), "8' 0\"");
  for (const [typed, ft] of [["24'", 24], ["24' 6\"", 24.5], ["24'-6\"", 24.5], ['24 6', 24.5], ['7.5', 7.5], ['90"', 7.5], ["10'6", 10.5]]) assert.equal(parseLength(typed), ft, typed);
  for (const bad of ['', 'abc', "'6", '-3']) assert.equal(parseLength(bad), null, bad);
  // 1/4" = 1'-0": 18 points a foot. A 360-point line is 20 feet; a 180 x 360 point rectangle is 10' x 20' = 200 SF.
  assert.equal(measure({ kind: 'line', points: [[0, 0], [360, 0]] }, 18), "20' 0\"");
  assert.equal(measure({ kind: 'run', points: [[0, 0], [180, 0], [180, 90]] }, 18), "15' 0\"");
  assert.equal(measure({ kind: 'area', points: [[0, 0], [180, 0], [180, 360], [0, 360]] }, 18), '200 SF');
  assert.equal(measure({ kind: 'count', points: [[1, 1], [2, 2], [3, 3]] }, null), '× 3');
  assert.equal(measure({ kind: 'line', points: [[0, 0], [1, 1]] }, null), 'Set the scale');
});

async function setup() {
  const db = await freshDb();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Chino Retail TI' })).body;
  const label = (await call('alice', 'GET', '/api/file-labels')).body.find((l) => l.access === 'job')?.id ?? (await call('alice', 'GET', '/api/file-labels')).body[0].id;
  const upload = async (name, bytes) => {
    const res = await app.request(`/api/projects/${job.id}/files?labels=${label}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-test-user': 'alice', 'content-type': 'application/octet-stream' }, body: bytes });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  };
  return { call, job, upload };
}

test('a sheet keeps its scale and marks: saved by people who run jobs, read by crew, one company only', async () => {
  const { call, upload } = await setup();
  const plan = await upload('A1.1 Floor plan.pdf', new TextEncoder().encode('%PDF-1.4 plan'));
  assert.deepEqual((await call('alice', 'GET', `/api/files/${plan.id}/sheets`)).body, []);
  const marks = [{ kind: 'line', points: [[10.123, 20], [370, 20]], label: '  North   wall ' }, { kind: 'area', points: [[0, 0], [180, 0], [180, 360]] }, { kind: 'count', points: [[5, 5]] }];
  const saved = await call('alice', 'PUT', `/api/files/${plan.id}/sheets/2`, { pointsPerFoot: 18, scaleLabel: '1/4" = 1\'-0"', marks });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.marks[0], { kind: 'line', points: [[10.12, 20], [370, 20]], label: 'North wall' });
  // Saving again replaces the sheet's set.
  await call('alice', 'PUT', `/api/files/${plan.id}/sheets/2`, { pointsPerFoot: 18, scaleLabel: '1/4" = 1\'-0"', marks: marks.slice(0, 1) });
  const read = (await call('carl', 'GET', `/api/files/${plan.id}/sheets`)).body;
  assert.deepEqual(read.map((s) => [s.page, s.pointsPerFoot, s.scaleLabel, s.marks.length]), [[2, 18, '1/4" = 1\'-0"', 1]], 'crew read the sheet');
  assert.equal((await call('carl', 'PUT', `/api/files/${plan.id}/sheets/2`, { marks: [] })).status, 403, 'crew cannot save');
  assert.equal((await call('bob', 'GET', `/api/files/${plan.id}/sheets`)).status, 404, 'another company sees nothing');
  for (const bad of [{ pointsPerFoot: -1 }, { marks: [{ kind: 'circle', points: [[1, 1]] }] }, { marks: [{ kind: 'line', points: [[1, 1]] }] }, { marks: [{ kind: 'area', points: [[0, 0], [1, 1]] }] }, { marks: [{ kind: 'line', points: [[0, 0], ['x', 1]] }] }]) {
    assert.equal((await call('alice', 'PUT', `/api/files/${plan.id}/sheets/1`, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call('alice', 'PUT', `/api/files/${plan.id}/sheets/0`, { marks: [] })).status, 400);
  const photo = await upload('site.png', Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  assert.equal((await call('alice', 'GET', `/api/files/${photo.id}/sheets`)).status, 404, 'only PDFs have sheets');
});
