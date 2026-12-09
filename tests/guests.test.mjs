// Outside collaborators (role 'guest', db/migrations/0023): invited to one
// job, they see that job and nothing else: no other jobs, no money, no
// settings, no team list, in the API and in the database itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withTenant } from '../src/db/tenant.js';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), gina: person('gina'), carl: person('carl') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const jobA = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  const jobB = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars' })).body;
  await call('alice', 'PUT', `/api/projects/${jobA.id}/money`, { contractAmountCents: 5000000, paymentStatusId: null });
  const crew = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: crew.token });
  return { db, call, jobA, jobB };
}

test('a guest is invited to a job and sees only that job', async () => {
  const { db, call, jobA, jobB } = await setup();
  // A job is required, and it must be one of the company's own.
  assert.equal((await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'gina@example.com', role: 'guest' })).status, 400);
  const theirs = (await call('bob', 'POST', '/api/projects', { name: 'Their job' })).body;
  assert.equal((await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'gina@example.com', role: 'guest', projectId: theirs.id })).status, 400);
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'gina@example.com', role: 'guest', projectId: jobA.id, jobScope: 'all' })).body;
  assert.equal(inv.jobScope, 'assigned');
  assert.equal((await call('alice', 'GET', '/api/invitations')).body[0].jobName, 'UPS 6626');
  assert.equal((await call('gina', 'POST', '/api/invitations/accept', { token: inv.token })).body.role, 'guest');

  const me = (await call('gina', 'GET', '/api/me')).body.current;
  assert.deepEqual([me.role, me.jobScope, me.permissions], ['guest', 'assigned', ['projects.view']]);
  assert.deepEqual((await call('gina', 'GET', '/api/projects')).body.map((p) => p.name), ['UPS 6626']);
  assert.equal((await call('gina', 'GET', `/api/projects/${jobA.id}`)).status, 200);
  assert.equal((await call('gina', 'GET', `/api/projects/${jobB.id}`)).status, 404);
  // No money, documents, settings, team list, audit log or changes to the job.
  for (const path of [`/api/projects/${jobA.id}/money`, `/api/projects/${jobA.id}/payments`, `/api/projects/${jobA.id}/documents`, `/api/projects/${jobA.id}/invoices`, '/api/project-money', '/api/checks', '/api/members', '/api/invitations', '/api/company', '/api/templates', '/api/audit']) {
    assert.equal((await call('gina', 'GET', path)).status, 403, path);
  }
  assert.equal((await call('gina', 'PATCH', `/api/projects/${jobA.id}`, { name: 'Mine' })).status, 403);
  // On the job's crew list a guest sees only themselves, not the company's people.
  assert.deepEqual((await call('gina', 'GET', `/api/projects/${jobA.id}/crew`)).body.map((c) => c.name), ['gina']);

  // The database agrees, whatever query is run.
  const gina = (await call('alice', 'GET', '/api/members')).body.find((m) => m.role === 'guest');
  const company = (await call('alice', 'GET', '/api/me')).body.current.companyId;
  const ctx = { companyId: company, userId: gina.userId, role: 'guest', jobScope: 'assigned' };
  const seen = await withTenant(db, ctx, async (tx) => ({
    members: (await tx.query('SELECT user_id FROM memberships')).rows.length,
    users: (await tx.query('SELECT id FROM users')).rows.length,
    jobs: (await tx.query('SELECT id FROM projects')).rows.length,
    money: (await tx.query('SELECT 1 FROM project_money')).rows.length,
  }));
  assert.deepEqual(seen, { members: 1, users: 1, jobs: 1, money: 0 });

  // The owner puts the guest on a second job from that job's crew list.
  assert.ok([200, 204].includes((await call('alice', 'PUT', `/api/projects/${jobB.id}/crew/${gina.userId}`)).status));
  assert.equal((await call('gina', 'GET', '/api/projects')).body.length, 2);
});

test('a guest cannot be given extra permissions or a wider view', async () => {
  const { call, jobA } = await setup();
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'gina@example.com', role: 'guest', projectId: jobA.id })).body;
  await call('gina', 'POST', '/api/invitations/accept', { token: inv.token });
  const gina = (await call('alice', 'GET', '/api/members')).body.find((m) => m.role === 'guest');
  assert.equal((await call('alice', 'PATCH', `/api/members/${gina.id}`, { grants: ['financials.view'] })).status, 400);
  // Whatever scope is stored, a guest stays limited to their jobs.
  await call('alice', 'PATCH', `/api/members/${gina.id}`, { jobScope: 'all' });
  assert.equal((await call('gina', 'GET', '/api/me')).body.current.jobScope, 'assigned');
  // Someone with grants who is turned into a guest loses them.
  const carl = (await call('alice', 'GET', '/api/members')).body.find((m) => m.role === 'crew');
  await call('alice', 'PATCH', `/api/members/${carl.id}`, { grants: ['financials.view'] });
  assert.deepEqual((await call('alice', 'PATCH', `/api/members/${carl.id}`, { role: 'guest' })).body.grants, []);
  assert.equal((await call('carl', 'GET', '/api/project-money')).status, 403);
  assert.deepEqual((await call('carl', 'GET', '/api/projects')).body, []);
});
