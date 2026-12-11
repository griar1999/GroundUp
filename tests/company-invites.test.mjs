// One-time "start your own company" invitations (src/services/company-invites.js, migration 0058): with sign-up
// closed, only the platform admin can let a named person make a company, that person makes exactly one, it starts
// with an empty price book, and their invited mobile becomes their profile number.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withSystem } from '../src/db/tenant.js';

async function setup() {
  const db = await freshDb();
  const people = { admin: person('admin'), alice: person('alice'), fred: person('fred'), eve: person('eve') };
  const { call } = testApp(db, people, { openSignup: false });
  // The admin and their own company, as on the live site.
  await call('admin', 'GET', '/api/me');
  await withSystem(db, (tx) => tx.query("INSERT INTO users (auth_subject, email, full_name, is_platform_admin) VALUES ('auth|admin', 'admin@example.com', 'admin', true) ON CONFLICT (auth_subject) DO UPDATE SET is_platform_admin = true"));
  assert.equal((await call('admin', 'POST', '/api/signup', { companyName: 'Elite Construction' })).status, 201);
  return { db, call };
}

test('only the platform admin invites someone to start a company, with an e-mail and a mobile number', async () => {
  const { call } = await setup();
  assert.equal((await call('alice', 'GET', '/api/admin/company-invites')).status, 404);
  assert.equal((await call('alice', 'POST', '/api/admin/company-invites', { email: 'fred@example.com', mobile: '5035550111' })).status, 404);
  assert.equal((await call('admin', 'POST', '/api/admin/company-invites', { email: 'fred@example.com' })).body.error, 'invalid_mobile');
  assert.equal((await call('admin', 'POST', '/api/admin/company-invites', { email: 'nope', mobile: '5035550111' })).body.error, 'invalid_email');
  const made = await call('admin', 'POST', '/api/admin/company-invites', { email: ' Fred@Example.com ', mobile: '(503) 555-0111' });
  assert.equal(made.status, 200);
  assert.deepEqual([made.body.email, made.body.mobile, made.body.link.endsWith('/auth/signup')], ['fred@example.com', '+15035550111', true]);
  // Inviting again replaces the waiting one.
  await call('admin', 'POST', '/api/admin/company-invites', { email: 'fred@example.com', mobile: '(503) 555-0112' });
  const list = (await call('admin', 'GET', '/api/admin/company-invites')).body;
  assert.deepEqual(list.map((i) => [i.email, i.mobile]), [['fred@example.com', '+15035550112']]);
});

test('the invited person makes one company with an empty price book; nobody else can', async () => {
  const { db, call } = await setup();
  // Not invited: refused, and the screens are told so.
  assert.equal((await call('eve', 'GET', '/api/me')).body.canCreateCompany, false);
  assert.equal((await call('eve', 'POST', '/api/signup', { companyName: 'Eve Co' })).status, 403);

  await call('admin', 'POST', '/api/admin/company-invites', { email: 'fred@example.com', mobile: '503-555-0111' });
  assert.equal((await call('eve', 'POST', '/api/signup', { companyName: 'Eve Co' })).status, 403, 'an invitation for someone else does not help');
  assert.equal((await call('fred', 'GET', '/api/me')).body.canCreateCompany, true);
  const made = await call('fred', 'POST', '/api/signup', { companyName: 'Fred Builders' });
  assert.equal(made.status, 201);
  const me = (await call('fred', 'GET', '/api/me')).body;
  assert.deepEqual([me.memberships.length, me.memberships[0].role, me.canCreateCompany], [1, 'owner', false]);
  const hdr = { 'x-company-id': made.body.company.id };
  assert.deepEqual((await call('fred', 'GET', '/api/price-items', undefined, hdr)).body.items, [], 'no starter prices for an outside company');
  const members = (await call('fred', 'GET', '/api/members', undefined, hdr)).body;
  assert.deepEqual([members[0].mobile, members[0].smsOk], ['+15035550111', false]);
  // Used up: a second company is refused, and the admin's waiting list is empty.
  assert.equal((await call('fred', 'POST', '/api/signup', { companyName: 'Fred Two' })).status, 403);
  assert.deepEqual((await call('admin', 'GET', '/api/admin/company-invites')).body, []);
  const used = (await db.query('SELECT used_at IS NOT NULL AS used, company_id = $1 AS same FROM company_invites', [made.body.company.id])).rows;
  assert.deepEqual(used, [{ used: true, same: true }]);
  // The admin's own company still gets its starter prices.
  assert.ok((await call('admin', 'GET', '/api/price-items')).body.items.length > 0);
});

test('a cancelled invitation no longer lets them start a company', async () => {
  const { call } = await setup();
  const inv = (await call('admin', 'POST', '/api/admin/company-invites', { email: 'fred@example.com', mobile: '5035550111' })).body;
  assert.equal((await call('admin', 'DELETE', `/api/admin/company-invites/${inv.id}`)).status, 200);
  assert.equal((await call('fred', 'POST', '/api/signup', { companyName: 'Fred Builders' })).status, 403);
});

test('someone who signed in without the invitation link sees their own invitations and can join, never another person\'s', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), cory: person('cory'), eve: person('eve') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'cory@example.com', role: 'crew' });
  const mine = (await call('cory', 'GET', '/api/invitations/mine')).body;
  assert.deepEqual(mine.map((i) => [i.companyName, i.role]), [['Alpha Builders', 'crew']]);
  assert.deepEqual((await call('eve', 'GET', '/api/invitations/mine')).body, [], 'nobody else sees it');
  assert.equal((await call('eve', 'POST', '/api/invitations/accept', { invitationId: mine[0].id })).status, 400, 'nor can anyone else accept it');
  assert.equal((await call('cory', 'POST', '/api/invitations/accept', { invitationId: mine[0].id })).status, 200);
  assert.equal((await call('cory', 'GET', '/api/me')).body.memberships[0].role, 'crew');
  assert.deepEqual((await call('cory', 'GET', '/api/invitations/mine')).body, [], 'used up');
});
