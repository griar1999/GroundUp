// tests/memberpay.test.mjs
// Team pay (migration 0076, src/services/members.js withPay / setMemberPay): money people see each member's pay on
// GET /api/members, nobody else receives it at all, only money editors who manage the team change it, and the
// activity log records the change without the amount; and the Clients list's contract price and collected. Run with
// `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

test('Team pay: seen and changed by money people only; Clients list totals', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), carl: person('carl'), bob: person('bob') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const carl = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'carl@example.com');
  assert.equal(carl.pay, null, 'no pay yet, but the field is there for the owner');

  assert.equal((await call('alice', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 3250, per: 'hour' })).status, 200);
  assert.deepEqual((await call('alice', 'GET', '/api/members')).body.find((m) => m.id === carl.id).pay, { amountCents: 3250, per: 'hour', hoursPerDay: null });
  const crewView = (await call('carl', 'GET', '/api/members')).body;
  assert.ok(crewView.every((m) => !('pay' in m)), 'crew never receive pay');
  assert.equal((await call('carl', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 999999, per: 'hour' })).status, 403);
  assert.equal((await call('bob', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 1, per: 'hour' })).status, 404, 'another company');
  assert.equal((await call('alice', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 12.5, per: 'hour' })).status, 400);
  assert.equal((await call('alice', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 100, per: 'fortnight' })).status, 400);
  const logged = (await db.query("SELECT detail FROM audit_log WHERE action = 'member.pay_changed'")).rows;
  assert.equal(logged.length, 1);
  assert.equal(JSON.stringify(logged[0].detail).includes('3250'), false, 'no amount in the log');
  await call('alice', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: null });
  assert.equal((await call('alice', 'GET', '/api/members')).body.find((m) => m.id === carl.id).pay, null, 'cleared');

  // Clients: address, contract price and collected (money people only).
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'UPS Group' })).body;
  const client = (await call('alice', 'GET', '/api/clients')).body.find((c) => c.name === 'UPS Group');
  await call('alice', 'PATCH', `/api/clients/${client.id}`, { addressLine: '1 Main St', city: 'Yuma', region: 'AZ', postalCode: '85364' });
  const row = (await call('alice', 'GET', '/api/clients')).body.find((c) => c.id === client.id);
  assert.deepEqual([row.address, row.contractCents, row.collectedCents], ['1 Main St, Yuma, AZ 85364', 0, 0]);
  assert.ok(job.id);
});

test('Team: owners rename and remove members; limits on both', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), carl: person('carl'), bob: person('bob') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const list = (await call('alice', 'GET', '/api/members')).body;
  const carl = list.find((m) => m.email === 'carl@example.com');
  const alice = list.find((m) => m.email !== 'carl@example.com');

  assert.equal((await call('alice', 'PATCH', `/api/members/${carl.id}`, { name: '  Carl   Diaz ' })).status, 200);
  assert.equal((await call('alice', 'GET', '/api/members')).body.find((m) => m.id === carl.id).fullName, 'Carl Diaz');
  assert.equal((await call('alice', 'PATCH', `/api/members/${carl.id}`, { name: '' })).status, 400);
  assert.equal((await call('carl', 'PATCH', `/api/members/${alice.id}`, { name: 'X' })).status, 403, 'crew cannot rename');
  assert.equal((await call('bob', 'PATCH', `/api/members/${carl.id}`, { name: 'X' })).status, 404, 'another company');

  assert.equal((await call('carl', 'DELETE', `/api/members/${alice.id}`)).status, 403, 'crew cannot remove');

  // Carl joins Beta too: Alpha's owner may no longer rename him.
  const inv2 = (await call('bob', 'POST', '/api/invitations', { mobile: '5035550101', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv2.token });
  assert.equal((await call('alice', 'PATCH', `/api/members/${carl.id}`, { name: 'Someone Else' })).status, 409);

  assert.equal((await call('alice', 'DELETE', `/api/members/${alice.id}`)).status, 409, 'not yourself');
  assert.equal((await call('bob', 'DELETE', `/api/members/${carl.id}`)).status, 404, 'another company');
  assert.equal((await call('alice', 'DELETE', `/api/members/${carl.id}`)).status, 200);
  assert.equal((await call('alice', 'GET', '/api/members')).body.some((m) => m.id === carl.id), false, 'gone from Alpha');
  assert.equal((await call('bob', 'GET', '/api/members')).body.some((m) => m.email === 'carl@example.com'), true, 'still in Beta');
});

test('Member profile: date of birth and address for team managers only; hours in a day with day pay', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), carl: person('carl'), bob: person('bob') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const carl = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'carl@example.com');
  assert.deepEqual(carl.profile, { birthDate: null, addressLine: '', city: '', region: '', postalCode: '' });

  const saved = await call('alice', 'PUT', `/api/members/${carl.id}/profile`, { birthDate: '1990-04-12', addressLine: '1 Main St', city: 'Yuma', region: 'AZ', postalCode: '85364' });
  assert.equal(saved.status, 200);
  assert.deepEqual((await call('alice', 'GET', '/api/members')).body.find((m) => m.id === carl.id).profile, { birthDate: '1990-04-12', addressLine: '1 Main St', city: 'Yuma', region: 'AZ', postalCode: '85364' });
  assert.equal((await call('alice', 'PUT', `/api/members/${carl.id}/profile`, { birthDate: '1990-02-31' })).status, 400);
  assert.equal((await call('alice', 'PUT', `/api/members/${carl.id}/profile`, { birthDate: '2999-01-01' })).status, 400);
  assert.ok((await call('carl', 'GET', '/api/members')).body.every((m) => !('profile' in m)), 'crew never receive it');
  assert.equal((await call('carl', 'PUT', `/api/members/${carl.id}/profile`, { city: 'X' })).status, 403);
  assert.equal((await call('bob', 'PUT', `/api/members/${carl.id}/profile`, { city: 'X' })).status, 404);
  const log = (await db.query("SELECT detail FROM audit_log WHERE action = 'member.profile_changed'")).rows;
  assert.equal(JSON.stringify(log).includes('1990'), false, 'no details in the log');

  await call('alice', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 28000, per: 'day', hoursPerDay: 9 });
  assert.deepEqual((await call('alice', 'GET', '/api/members')).body.find((m) => m.id === carl.id).pay, { amountCents: 28000, per: 'day', hoursPerDay: 9 });
  assert.equal((await call('alice', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 28000, per: 'day', hoursPerDay: 30 })).status, 400);
  await call('alice', 'PUT', `/api/members/${carl.id}/pay`, { amountCents: 3500, per: 'hour', hoursPerDay: 9 });
  assert.equal((await call('alice', 'GET', '/api/members')).body.find((m) => m.id === carl.id).pay.hoursPerDay, null, 'hours kept only for day pay');
});
