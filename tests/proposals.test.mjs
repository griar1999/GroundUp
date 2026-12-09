// Proposals and budgets (0054; src/services/estimates.js, documents.js, budget.js): a proposal made from the
// estimate and sent on a signing link; the client views it, asks for changes or approves it by signing; approval
// awards the job and freezes the estimate as its budget; spending on the job is put against budget lines. All of
// it is money, one company only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

const STROKES = [[[10, 10], [40, 60], [80, 20], [120, 70], [160, 30]], [[200, 40], [240, 80], [280, 40], [320, 90]]];

async function setup() {
  const db = await freshDb();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6844' })).body;
  const at = `/api/projects/${job.id}/estimate`;
  const client = async (method, path, body) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : null };
  };
  return { db, call, client, job, at };
}

async function priced(call, at) {
  await call('alice', 'POST', at, { template: 'ups-laser-lite' });
  await call('alice', 'PUT', at, { kind: 'firm', sizeSf: 1000 });
  const e = (await call('alice', 'GET', at)).body.estimate;
  const id = (item) => e.lines.find((l) => l.item === item).id;
  await call('alice', 'PUT', `${at}/lines/${id('Dumpster Cost and Permit')}`, { bidCents: 330000 });
  await call('alice', 'PUT', `${at}/lines/${id('Outlets / Receptacles')}`, { qty: 8, unit: 'ea', unitCostCents: 28000, source: 'manual' });
  await call('alice', 'PUT', `${at}/lines/${id('Relocate Existing Heads')}`, { bidCents: 150000, source: 'alw' });
  await call('alice', 'PUT', `${at}/lines/${id('Keyless Entry / Low Voltage')}`, { source: 'excl' });
  return (await call('alice', 'GET', at)).body.estimate;
}

test('a proposal is made from the estimate, viewed, changed and approved; approval awards the job and keeps the budget', async () => {
  const { db, call, client, job, at } = await setup();
  assert.equal((await call('alice', 'POST', `${at}/proposal`, {})).status, 404);
  await call('alice', 'POST', at, { template: 'ups-laser-lite' });
  assert.equal((await call('alice', 'POST', `${at}/proposal`, {})).status, 400);
  const e = await priced(call, at);
  // Work $3,300 + $2,240 + $1,500 = $7,040; JSML 1,000 SF x $12.50 = $12,500; OH&P min $10,000.
  assert.equal(e.totalCents, 704000 + 1250000 + 1000000);

  const preview = (await call('alice', 'GET', `${at}/proposal/preview`)).body;
  assert.match(preview.body, /SCOPE INCLUDED\n- Demolition: Dumpster Cost and Permit\n- Electrical: Outlets \/ Receptacles \(8 ea\)/);
  assert.match(preview.body, /ALLOWANCES\n- Relocate Existing Heads: \$1,500\.00/);
  assert.match(preview.body, /EXCLUSIONS\n- Keyless Entry \/ Low Voltage\n- Permit fees \(TBD\)/);
  assert.match(preview.body, /TOTAL \$29,540\.00$/);
  assert.equal((await call('pam', 'POST', `${at}/proposal`, {})).status, 403);
  assert.equal((await call('bob', 'POST', `${at}/proposal`, {})).status, 404);

  const first = (await call('alice', 'POST', `${at}/proposal`, { recipientName: 'Pat Owner' })).body;
  assert.deepEqual([first.kind, first.amountCents, first.status], ['proposal', 2954000, 'sent']);
  // A second proposal cancels the first; only one is live.
  const sent = (await call('alice', 'POST', `${at}/proposal`, { recipientName: 'Pat Owner' })).body;
  assert.equal((await client('GET', `/api/public/sign/${first.token}`)).status, 404);
  let p = (await call('alice', 'GET', at)).body.estimate.proposal;
  assert.deepEqual([p.id, p.status, p.viewedAt], [sent.id, 'sent', null]);

  const view = (await client('GET', `/api/public/sign/${sent.token}`)).body;
  assert.deepEqual([view.kind, view.amountCents, view.changeRequest], ['proposal', 2954000, null]);
  assert.ok((await call('alice', 'GET', at)).body.estimate.proposal.viewedAt, 'opening the link marks it viewed');
  assert.equal((await client('POST', `/api/public/sign/${sent.token}/changes`, { message: '' })).status, 400);
  assert.equal((await client('POST', `/api/public/sign/${sent.token}/changes`, { message: 'Please price the restroom as well.' })).status, 200);
  p = (await call('alice', 'GET', at)).body.estimate.proposal;
  assert.deepEqual([p.status, p.changeRequest], ['sent', 'Please price the restroom as well.']);

  assert.equal((await client('POST', `/api/public/sign/${sent.token}`, { name: 'Pat Owner', strokes: STROKES, agree: true })).status, 200);
  const after = (await call('alice', 'GET', at)).body.estimate;
  assert.deepEqual([after.proposal.status, after.approvedVersion, after.version, after.approvedOn !== null], ['signed', 1, 2, true]);
  const jobRow = (await db.query('SELECT p.awarded_on IS NOT NULL AS awarded, m.contract_amount_cents::float8 AS contract FROM projects p LEFT JOIN project_money m ON m.project_id = p.id WHERE p.id = $1', [job.id])).rows[0];
  assert.deepEqual([jobRow.awarded, jobRow.contract], [true, 2954000]);
  assert.equal((await client('POST', `/api/public/sign/${sent.token}/changes`, { message: 'Too late' })).status, 409);
});

test('the budget is the approved cost side; spending is put against its lines; money only, one company', async () => {
  const { call, client, job, at } = await setup();
  const B = `/api/projects/${job.id}/budget`;
  assert.deepEqual((await call('alice', 'GET', B)).body, { approved: false });
  await priced(call, at);
  const sent = (await call('alice', 'POST', `${at}/proposal`, {})).body;
  await client('POST', `/api/public/sign/${sent.token}`, { name: 'Pat Owner', strokes: STROKES, agree: true });
  // A later edit to the estimate does not move the approved budget.
  const e = (await call('alice', 'GET', at)).body.estimate;
  await call('alice', 'PUT', `${at}/lines/${e.lines.find((l) => l.item === 'Dumpster Cost and Permit').id}`, { bidCents: 999900 });

  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: 'Dumpster haul', amountCents: 345000, paidBy: 'Elite', costDate: '2026-12-10' })).status < 300, true);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: 'Wire and boxes', amountCents: 90000, paidBy: 'Elite', costDate: '2026-12-11' })).status < 300, true);
  let b = (await call('alice', 'GET', B)).body;
  assert.deepEqual(b.lines.map((l) => [l.category, l.budgetCents, l.actualCents]), [['Demolition', 330000, 0], ['Electrical', 224000, 0], ['Fire & Safety', 150000, 0]]);
  assert.deepEqual([b.budgetCents, b.actualCents, b.open.length, b.totalCents], [704000, 435000, 2, 2954000]);

  const haul = b.open.find((r) => r.title === 'Dumpster haul');
  assert.equal((await call('pam', 'PUT', `${B}/links`, { key: haul.key, category: 'Demolition' })).status, 403);
  assert.equal((await call('bob', 'PUT', `${B}/links`, { key: haul.key, category: 'Demolition' })).status, 404);
  assert.equal((await call('alice', 'PUT', `${B}/links`, { key: haul.key, category: 'Plumbing' })).status, 400);
  assert.equal((await call('alice', 'PUT', `${B}/links`, { key: 'cost:00000000-0000-0000-0000-000000000000', category: 'Demolition' })).status, 400);
  assert.equal((await call('alice', 'PUT', `${B}/links`, { key: haul.key, category: 'Demolition' })).status, 204);
  b = (await call('alice', 'GET', B)).body;
  // Demolition is over: projected cost = $3,450 (over) + $2,240 + $1,500 + $900 not on a line = $8,090.
  assert.deepEqual([b.lines[0].actualCents, b.open.length, b.projectedProfitCents], [345000, 1, 2954000 - 809000]);
  assert.equal((await call('alice', 'PUT', `${B}/links`, { key: haul.key, category: null })).status, 204);
  assert.equal((await call('alice', 'GET', B)).body.open.length, 2);
  assert.equal((await call('pam', 'GET', B)).status, 403);
  assert.equal((await call('bob', 'GET', B)).status, 404);
});
