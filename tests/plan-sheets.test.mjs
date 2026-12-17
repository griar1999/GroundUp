// The plan viewer (public/plan-viewer.js) and its saved sheets (0061; src/services/plan-sheets.js): the measuring
// math (feet and inches, typed lengths, areas, scales), and the scale and marks kept per sheet: read by whoever may
// see the file (crew too), saved only by people who run jobs, checked, and never across companies.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { feetInches, parseLength, measure, cloudPath, thin } from '../public/plan-viewer.js';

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

async function setup(extra = {}) {
  const db = await freshDb();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') }, extra);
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

test('questions about the plans: a sheet picture or the whole set to the reader, for people who run jobs', async () => {
  const asked = [];
  const reader = {
    configured: true,
    dailyCapMicros: 25_000_000,
    askPlans: async (bytes, mime, q) => { asked.push({ size: bytes.length, mime, ...q, extra: q.extra.map((x) => x.mime) }); return { answer: '9\' 0" per the RCP.', sheets: ['A6.1'], assumptions: [], confidence: 'high', costMicros: 40_000 }; },
  };
  const { call, upload } = await setup({ reader });
  const plan = await upload('A-set.pdf', new TextEncoder().encode('%PDF-1.4 whole set'));
  const jpeg = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3));
  const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
  const history = Array.from({ length: 9 }, (_, i) => ({ q: `Q${i}`, a: `A${i}` }));
  const one = await call('alice', 'POST', `/api/files/${plan.id}/ask`, { question: ' Ceiling height in the break room? ', imageBase64: jpeg, zoomBase64: png, context: 'Scale: 1/4"', history });
  assert.deepEqual([one.status, one.body.answer, one.body.sheets, one.body.confidence], [200, '9\' 0" per the RCP.', ['A6.1'], 'high']);
  assert.deepEqual([asked[0].mime, asked[0].extra, asked[0].question, asked[0].context, asked[0].history.map((x) => x.q)], ['image/jpeg', ['image/png'], 'Ceiling height in the break room?', 'Scale: 1/4"', ['Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8']]);
  // The whole set: the PDF itself, read from storage.
  await call('alice', 'POST', `/api/files/${plan.id}/ask`, { question: 'How many 2x4 studs for the partitions?', scope: 'set' });
  assert.deepEqual([asked[1].mime, asked[1].size], ['application/pdf', 18]);
  assert.equal((await call('alice', 'POST', `/api/files/${plan.id}/ask`, { question: '', imageBase64: jpeg })).status, 400);
  assert.equal((await call('alice', 'POST', `/api/files/${plan.id}/ask`, { question: 'x', imageBase64: btoa('GIF89a') })).status, 400, 'only JPEG or PNG pictures');
  assert.equal((await call('carl', 'POST', `/api/files/${plan.id}/ask`, { question: 'x', imageBase64: jpeg })).status, 403, 'crew do not ask (each question costs money)');
  assert.equal((await call('bob', 'POST', `/api/files/${plan.id}/ask`, { question: 'x', imageBase64: jpeg })).status, 404, 'not another company\'s plans');
  assert.equal(asked.length, 2);
});

test('markup drawings: pen, highlighter, box, circle, arrow, cloud and notes keep their colour; nothing else gets in', async () => {
  const { call, upload } = await setup();
  const plan = await upload('A2.1 Reflected ceiling.pdf', new TextEncoder().encode('%PDF-1.4 plan'));
  const marks = [
    { kind: 'pen', points: [[1, 1], [5, 6], [9, 4]], color: '#2b7de9' },
    { kind: 'highlight', points: [[0, 0], [40, 0]], color: '#f5c518' },
    { kind: 'box', points: [[10, 10], [60, 40]], color: '#e5484d' },
    { kind: 'ellipse', points: [[10, 10], [60, 40]] },
    { kind: 'arrow', points: [[0, 0], [30, 30]], color: 'red; background:url(x)' },
    { kind: 'cloud', points: [[100, 100], [200, 150]], color: '#2f9e44' },
    { kind: 'text', points: [[50, 50]], label: '  Relocate   this diffuser ', color: '#1f2328' },
  ];
  const saved = await call('alice', 'PUT', `/api/files/${plan.id}/sheets/1`, { pointsPerFoot: 18, scaleLabel: 'x', marks });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const out = saved.body.marks;
  assert.deepEqual(out.map((m) => [m.kind, m.color ?? null]), [['pen', '#2b7de9'], ['highlight', '#f5c518'], ['box', '#e5484d'], ['ellipse', null], ['arrow', null], ['cloud', '#2f9e44'], ['text', '#1f2328']], 'only a known colour is kept');
  assert.equal(out[6].label, 'Relocate this diffuser');
  assert.equal((await call('alice', 'PUT', `/api/files/${plan.id}/sheets/1`, { marks: [{ kind: 'text', points: [[1, 1]], label: '   ' }] })).status, 400, 'a note needs words');
  assert.equal((await call('alice', 'PUT', `/api/files/${plan.id}/sheets/1`, { marks: [{ kind: 'box', points: [[1, 1]] }] })).status, 400, 'a box needs two corners');
  assert.equal(measure(marks[2], 18), '', 'drawings measure nothing');
  assert.match(cloudPath([[0, 0], [100, 40]]), /^M0,0( A[\d.]+,[\d.]+ 0 0 1 [\d.]+,[\d.]+)+ Z$/);
  const long = Array.from({ length: 900 }, (_, i) => [i, i]);
  const cut = thin(long);
  assert.equal(cut.length, 200); assert.deepEqual(cut[0], [0, 0]); assert.deepEqual(cut[199], [899, 899]);
});

test('stamps: a named box on the key is a stamp; a placed stamp keeps only where its picture comes from', async () => {
  const { call, upload } = await setup();
  const plan = await upload('E1.0 Power plan.pdf', new TextEncoder().encode('%PDF-1.4 plan'));
  const put = (marks) => call('alice', 'PUT', `/api/files/${plan.id}/sheets/2`, { marks });
  const def = { kind: 'stampdef', points: [[10, 10], [30, 28]], label: ' Duplex   outlet ' };
  const placed = { kind: 'stamp', points: [[100, 100], [120, 118]], label: 'Duplex outlet', src: { page: 1, box: [10, 10, 30, 28], extra: 'x' }, image: 'data:image/png;base64,AAAA' };
  const saved = await put([def, placed]);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.marks, [
    { kind: 'stampdef', points: [[10, 10], [30, 28]], label: 'Duplex outlet' },
    { kind: 'stamp', points: [[100, 100], [120, 118]], label: 'Duplex outlet', src: { page: 1, box: [10, 10, 30, 28] } },
  ], 'only the numbers are kept, never a picture or anything else sent');
  assert.equal((await put([{ ...def, label: '  ' }])).status, 400, 'a stamp needs a name');
  assert.equal((await put([{ ...placed, src: { page: 0, box: [10, 10, 30, 28] } }])).status, 400, 'its source page must be a page');
  assert.equal((await put([{ ...placed, src: { page: 1, box: [30, 10, 10, 28] } }])).status, 400, 'its source box must be a box');
  assert.equal((await put([{ ...placed, points: [[1, 1]] }])).status, 400, 'a stamp has two corners');
});
