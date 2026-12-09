// Bids kept apart from jobs (0056; src/services/projects.js, bids.listBids, estimates.approveEstimate): a bid is
// not in the Jobs list or the Dashboard until it is won; Won makes it a job with its starter steps; Lost keeps what
// was learned; a lost bid can be opened again; the client approving the proposal wins the bid.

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
  await call('alice', 'POST', '/api/settings/statuses', { kind: 'step', label: 'Demo' });
  const client = async (method, path, body) => (await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  return { db, call, client };
}

test('a bid stays off the Jobs list and Dashboard until won; Won adds the starter steps; Lost keeps what was learned', async () => {
  const { call } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Running job' })).body;
  const bid = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6844', stage: 'bid' })).body;
  assert.deepEqual([job.stage, bid.stage], ['job', 'bid']);
  assert.deepEqual((await call('alice', 'GET', '/api/projects')).body.map((p) => p.name), ['Running job']);
  assert.deepEqual((await call('alice', 'GET', '/api/projects?stage=bid')).body.map((p) => p.name), ['UPS 6844']);
  assert.deepEqual((await call('alice', 'GET', '/api/reports/work')).body.jobs.map((p) => p.name), ['Running job']);
  assert.equal((await call('alice', 'GET', `/api/projects/${bid.id}`)).body.tasks.length, 0, 'a bid has no construction steps yet');
  // The bid page itself still opens, with its estimate.
  assert.equal((await call('alice', 'GET', `/api/projects/${bid.id}`)).status, 200);
  const listed = (await call('alice', 'GET', '/api/bids')).body;
  assert.deepEqual(listed.map((b) => [b.name, b.totalCents, b.proposal]), [['UPS 6844', null, null]]);
  assert.equal((await call('pam', 'GET', '/api/bids')).body[0].totalCents, undefined, 'a project manager sees no amounts');
  assert.deepEqual((await call('bob', 'GET', '/api/bids')).body, []);

  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/won`)).status, 409);
  const won = (await call('alice', 'POST', `/api/projects/${bid.id}/won`)).body;
  assert.equal(won.stage, 'job');
  assert.ok(won.awardedOn);
  assert.equal((await call('alice', 'GET', '/api/projects')).body.length, 2);
  assert.ok((await call('alice', 'GET', `/api/projects/${bid.id}`)).body.tasks.some((t) => t.title === 'Demo'), 'won: the starter steps are added');

  const other = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8443', stage: 'bid' })).body;
  assert.equal((await call('alice', 'POST', `/api/projects/${other.id}/lost`, { priceCents: -1 })).status, 400);
  assert.equal((await call('bob', 'POST', `/api/projects/${other.id}/lost`, {})).status, 404);
  const lost = (await call('alice', 'POST', `/api/projects/${other.id}/lost`, { priceCents: 10950000, to: 'ABC Builders', reason: 'Price' })).body;
  assert.deepEqual([lost.stage, lost.lostPriceCents, lost.lostTo, lost.lostReason], ['lost', 10950000, 'ABC Builders', 'Price']);
  assert.equal((await call('alice', 'GET', '/api/bids')).body.length, 0);
  assert.equal((await call('alice', 'GET', '/api/bids?lost=1')).body[0].lostTo, 'ABC Builders');
  assert.equal((await call('alice', 'POST', `/api/projects/${other.id}/reopen`)).body.stage, 'bid');
  assert.equal((await call('alice', 'POST', `/api/projects/${other.id}/reopen`)).status, 409);
});

test('the client approving the proposal wins the bid', async () => {
  const { call, client } = await setup();
  const bid = (await call('alice', 'POST', '/api/projects', { name: 'UPS 3591', stage: 'bid' })).body;
  const at = `/api/projects/${bid.id}/estimate`;
  await call('alice', 'POST', at, { template: 'blank' });
  await call('alice', 'POST', `${at}/lines`, { category: 'Demolition', item: 'Demo', bidCents: 650000 });
  const listed = (await call('alice', 'GET', '/api/bids')).body[0];
  assert.equal(listed.totalCents, 650000);
  const sent = (await call('alice', 'POST', `${at}/proposal`, {})).body;
  assert.equal((await call('alice', 'GET', '/api/bids')).body[0].proposal.status, 'sent');
  assert.equal(await client('POST', `/api/public/sign/${sent.token}`, { name: 'Pat Owner', strokes: STROKES, agree: true }), 200);
  const p = (await call('alice', 'GET', `/api/projects/${bid.id}`)).body;
  assert.deepEqual([p.stage, p.awardedOn !== null], ['job', true]);
  assert.ok((await call('alice', 'GET', `/api/projects/${bid.id}`)).body.tasks.some((t) => t.title === 'Demo'));
});
