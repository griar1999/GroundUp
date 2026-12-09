// Project coordinators (src/services/coordinators.js): one coordinator can be on many jobs,
// a job names its coordinator when saved, and only the people who run jobs in the same
// company can see or change them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  return { call };
}

test('a coordinator named on jobs is one record shared by those jobs', async () => {
  const { call } = await setup();
  const a = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', coordinatorName: 'Eddie Sample' })).body;
  const b = (await call('pam', 'POST', '/api/projects', { name: 'UPS 0693', coordinatorName: '  eddie sample ' })).body;
  assert.ok(a.coordinatorId);
  assert.equal(a.coordinatorId, b.coordinatorId);
  assert.equal(a.coordinatorName, 'Eddie Sample');
  const list = (await call('alice', 'GET', '/api/coordinators')).body;
  assert.equal(list.length, 1);
  assert.equal(list[0].jobs, 2);

  // Details typed on the profile show on every job of theirs.
  const saved = (await call('alice', 'PATCH', `/api/coordinators/${a.coordinatorId}`, { organization: 'UPS HQ', phone: '213-555-0111', email: 'eddie@example.com' })).body;
  assert.deepEqual(saved.jobs.map((j) => j.name).sort(), ['UPS 0693', 'UPS 6626']);
  const again = (await call('alice', 'GET', `/api/projects/${b.id}`)).body;
  assert.equal(again.coordinatorPhone, '213-555-0111');
  assert.equal(again.coordinatorOrganization, 'UPS HQ');

  // An empty name takes the coordinator off the job; other fields leave it alone.
  assert.equal((await call('alice', 'PATCH', `/api/projects/${a.id}`, { notes: 'x' })).body.coordinatorId, a.coordinatorId);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${a.id}`, { coordinatorName: '' })).body.coordinatorId, null);
  assert.equal((await call('alice', 'GET', '/api/coordinators')).body[0].jobs, 1);

  // Names are unique in a company; removing a coordinator leaves the job in place.
  assert.equal((await call('alice', 'POST', '/api/coordinators', { name: 'EDDIE SAMPLE' })).status, 409);
  assert.equal((await call('alice', 'POST', '/api/coordinators', { name: '' })).status, 400);
  assert.equal((await call('alice', 'DELETE', `/api/coordinators/${b.coordinatorId}`)).status, 204);
  assert.equal((await call('alice', 'GET', `/api/projects/${b.id}`)).body.coordinatorId, null);
});

test('crew and other companies cannot see or change coordinators', async () => {
  const { call } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', coordinatorName: 'Eddie Sample' })).body;
  await call('alice', 'PATCH', `/api/coordinators/${job.coordinatorId}`, { phone: '213-555-0111' });
  assert.equal((await call('carl', 'GET', '/api/coordinators')).status, 403);
  assert.equal((await call('carl', 'POST', '/api/coordinators', { name: 'X' })).status, 403);
  assert.deepEqual((await call('bob', 'GET', '/api/coordinators')).body, []);
  assert.equal((await call('bob', 'GET', `/api/coordinators/${job.coordinatorId}`)).status, 404);
  assert.equal((await call('bob', 'PATCH', `/api/coordinators/${job.coordinatorId}`, { name: 'Taken' })).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/coordinators/${job.coordinatorId}`)).status, 404);
  // The same name in another company is a separate record.
  const other = (await call('bob', 'POST', '/api/projects', { name: 'Their job', coordinatorName: 'Eddie Sample' })).body;
  assert.notEqual(other.coordinatorId, job.coordinatorId);
  assert.equal(other.coordinatorPhone, '');
});

// Kept here because this file already sets up a company with an owner, a PM and crew.
test('a pending invitation can be sent again or cancelled, and inviting an address again replaces the earlier one', async () => {
  const { call } = await setup();
  const first = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'new@example.com', role: 'crew' })).body;
  const second = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'New@Example.com', role: 'office' })).body;
  const pending = (await call('alice', 'GET', '/api/invitations')).body.filter((i) => i.email === 'new@example.com');
  assert.deepEqual(pending.map((i) => [i.id, i.role]), [[second.id, 'office']]);

  // Sending again gives a new link; the earlier ones no longer work.
  const again = (await call('alice', 'POST', `/api/invitations/${second.id}/resend`)).body;
  assert.equal(again.email, 'new@example.com');
  assert.ok(again.token && again.token !== second.token && again.token !== first.token);
  assert.equal((await call('pam', 'POST', `/api/invitations/${second.id}/resend`)).status, 403);
  assert.equal((await call('bob', 'POST', `/api/invitations/${second.id}/resend`)).status, 404);

  // Still one pending invitation for the address, with the same role.
  assert.deepEqual((await call('alice', 'GET', '/api/invitations')).body.filter((i) => i.email === 'new@example.com').map((i) => [i.id, i.role]), [[again.id, 'office']]);
  // Cancelling removes it; it cannot be sent again afterwards.
  assert.equal((await call('alice', 'DELETE', `/api/invitations/${again.id}`)).status, 204);
  assert.equal((await call('alice', 'POST', `/api/invitations/${again.id}/resend`)).status, 404);
  assert.equal((await call('alice', 'GET', '/api/invitations')).body.filter((i) => i.email === 'new@example.com').length, 0);
});
