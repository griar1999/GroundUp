// Plans, modules and the GroundUp admin (src/services/plans.js, src/modules.js).
// A plan decides which modules a company may use, the owner may switch
// included ones off, and only the platform admin may change plans.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withTenant } from '../src/db/tenant.js';
import { enabledModules, moduleForPath } from '../src/modules.js';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), dana: person('dana'), gus: person('gus') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { email: 'dana@example.com', role: 'office' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });
  // gus is the GroundUp admin: flagged by hand, exactly as in production.
  await call('gus', 'POST', '/api/signup', { companyName: 'GroundUp HQ' });
  await db.query("UPDATE users SET is_platform_admin = true WHERE email = 'gus@example.com'");
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  return { db, call, job };
}

test('module helpers', () => {
  assert.deepEqual(enabledModules(['documents', 'payments', 'invoicing'], ['payments']), ['documents'], 'invoicing falls with payments');
  assert.deepEqual(enabledModules(['checks', 'bogus'], []), ['checks']);
  assert.equal(moduleForPath('/api/checks'), 'checks');
  assert.equal(moduleForPath('/api/checks/attachments'), 'checks');
  assert.equal(moduleForPath('/api/projects/abc/checks'), 'checks');
  assert.equal(moduleForPath('/api/projects/abc/payments/from-milestones'), 'payments');
  assert.equal(moduleForPath('/api/settings/milestones/abc'), 'payments');
  assert.equal(moduleForPath('/api/documents/abc/file'), 'documents');
  assert.equal(moduleForPath('/api/projects/abc'), null);
  assert.equal(moduleForPath('/api/projects/abc/attachments'), null);
});

test('new companies start on the starting plan with everything on', async () => {
  const { call } = await setup();
  const me = (await call('alice', 'GET', '/api/me')).body;
  assert.equal(me.admin, false);
  assert.equal(me.current.plan, 'Premier');
  assert.deepEqual(me.current.modules, ['documents', 'payments', 'checks', 'invoicing', 'alerts', 'email', 'quickbooks', 'bankfeed']);
  assert.equal(me.current.planModules, undefined);
});

test('only the GroundUp admin reaches the admin routes, and sees no client data', async () => {
  const { call } = await setup();
  for (const who of ['alice', 'dana']) {
    assert.equal((await call(who, 'GET', '/api/admin/companies')).status, 404);
    assert.equal((await call(who, 'GET', '/api/admin/plans')).status, 404);
  }
  assert.equal((await call('gus', 'GET', '/api/me')).body.admin, true);
  const list = (await call('gus', 'GET', '/api/admin/companies')).body;
  assert.deepEqual(list.map((c) => [c.name, c.people, c.jobs]), [['Alpha Builders', 2, 1], ['Beta Construction', 1, 0], ['GroundUp HQ', 1, 0]]);
  assert.deepEqual(Object.keys(list[0]).sort(), ['createdAt', 'id', 'jobs', 'name', 'people', 'planId']);
  // Being the admin gives no way into another company's records.
  assert.equal((await call('gus', 'GET', '/api/projects', undefined, { 'x-company-id': list[0].id })).status, 403);
});

test('changing a plan switches the company\'s modules and its routes', async () => {
  const { call, job } = await setup();
  const plans = (await call('gus', 'GET', '/api/admin/plans')).body;
  assert.deepEqual(plans.map((p) => p.name), ['Basic', 'Pro', 'Premier']);
  const alpha = (await call('gus', 'GET', '/api/admin/companies')).body[0];
  const basic = plans[0];
  assert.equal((await call('alice', 'PATCH', `/api/admin/companies/${alpha.id}`, { planId: basic.id })).status, 404);
  assert.equal((await call('gus', 'PATCH', `/api/admin/companies/${alpha.id}`, { planId: basic.id })).body.planId, basic.id);

  assert.deepEqual((await call('alice', 'GET', '/api/me')).body.current.modules, ['documents']);
  for (const path of ['/api/checks', `/api/projects/${job.id}/checks`, `/api/projects/${job.id}/money`, `/api/projects/${job.id}/costs`, '/api/project-money', '/api/settings/milestones']) {
    const res = await call('alice', 'GET', path);
    assert.equal(res.status, 403, path);
    assert.equal(res.body.error, 'module_off');
  }
  assert.equal((await call('alice', 'POST', '/api/checks', { checkDate: '2026-12-03', payee: 'X', amountCents: 100 })).status, 403);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/documents`)).status, 200);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}`)).status, 200);
  // The other company is untouched.
  assert.equal((await call('bob', 'GET', '/api/checks')).status, 200);
  // The owner sees who changed the plan.
  assert.ok((await call('alice', 'GET', '/api/audit')).body.some((a) => a.action === 'company.plan_changed' && a.target === 'Basic'));

  const card = (await call('alice', 'GET', '/api/modules')).body;
  assert.equal(card.plan, 'Basic');
  assert.deepEqual(card.modules.filter((m) => m.included).map((m) => m.key), ['documents']);
  assert.equal(card.modules.find((m) => m.key === 'checks').unlockedBy, 'Pro');
  assert.equal(card.modules.find((m) => m.key === 'quickbooks').unlockedBy, 'Premier');
  const locked = await call('alice', 'PUT', '/api/modules/checks', { on: true });
  assert.equal(locked.status, 403);
  assert.equal(locked.body.error, 'not_in_plan');
});

test('an owner switches included modules; nobody else can', async () => {
  const { call, db } = await setup();
  assert.equal((await call('dana', 'GET', '/api/modules')).status, 200);
  assert.equal((await call('dana', 'PUT', '/api/modules/checks', { on: false })).status, 403);
  assert.equal((await call('alice', 'PUT', '/api/modules/nonsense', { on: false })).status, 400);
  assert.equal((await call('alice', 'PUT', '/api/modules/checks', { on: 'no' })).status, 400);

  const off = (await call('alice', 'PUT', '/api/modules/payments', { on: false })).body;
  assert.equal(off.modules.find((m) => m.key === 'payments').on, false);
  // Invoicing needs payments: still chosen, but not usable.
  const invoicing = off.modules.find((m) => m.key === 'invoicing');
  assert.deepEqual([invoicing.switchedOn, invoicing.on], [true, false]);
  assert.equal((await call('alice', 'GET', '/api/project-money')).status, 403);
  assert.equal((await call('alice', 'GET', '/api/checks')).status, 200);
  await call('alice', 'PUT', '/api/modules/payments', { on: false });
  const on = (await call('alice', 'PUT', '/api/modules/payments', { on: true })).body;
  assert.equal(on.modules.find((m) => m.key === 'invoicing').on, true);
  assert.equal((await call('alice', 'GET', '/api/project-money')).status, 200);

  // The database itself stops a company session from changing its plan or
  // making someone the admin, whatever the application code does.
  const me = (await call('alice', 'GET', '/api/me')).body;
  const ctx = { companyId: me.current.companyId, userId: me.user.id, role: 'owner' };
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query('UPDATE companies SET plan_id = (SELECT id FROM plans LIMIT 1)')), /permission denied/);
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query('UPDATE users SET is_platform_admin = true')), /permission denied/);
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query("UPDATE plans SET modules = '{}'")), /permission denied/);
});

test('the admin edits a plan', async () => {
  const { call } = await setup();
  const plans = (await call('gus', 'GET', '/api/admin/plans')).body;
  const pro = plans[1];
  const saved = await call('gus', 'PATCH', `/api/admin/plans/${pro.id}`, { name: 'Builder', priceCents: 9900, modules: ['checks', 'documents'], isDefault: true });
  assert.deepEqual([saved.body.name, saved.body.priceCents, saved.body.modules, saved.body.isDefault], ['Builder', 9900, ['documents', 'checks'], true]);
  assert.deepEqual((await call('gus', 'GET', '/api/admin/plans')).body.map((p) => p.isDefault), [false, true, false]);
  assert.equal((await call('gus', 'PATCH', `/api/admin/plans/${pro.id}`, { name: 'premier', modules: [] })).status, 409);
  assert.equal((await call('gus', 'PATCH', `/api/admin/plans/${pro.id}`, { name: 'Builder', modules: ['nope'] })).status, 400);
  assert.equal((await call('gus', 'PATCH', `/api/admin/plans/${pro.id}`, { name: 'Builder', modules: [], priceCents: 1.5 })).status, 400);
  // A company signing up now starts on the new starting plan.
  assert.equal((await call('gus', 'GET', '/api/admin/companies')).body.length, 3);
});

test('a change order entered by hand raises the contract; removing it takes that back', async () => {
  const { call, job } = await setup();
  const pay = (body) => call('alice', 'POST', `/api/projects/${job.id}/payments`, body);
  const contract = async () => (await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents;
  // No contract yet: there is nothing to add to.
  assert.equal((await pay({ title: 'CO1', amountCents: 250000, changeOrder: true })).body.error, 'contract_required');
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 11000000 });
  const share = (await pay({ title: 'Deposit', amountCents: 1100000 })).body;
  assert.equal(share.isChangeOrder, false);
  assert.equal(await contract(), 11000000, 'a share of the contract leaves it as it is');
  const co = (await pay({ title: 'CO1', amountCents: 250000, changeOrder: true })).body;
  assert.equal(co.isChangeOrder, true);
  assert.equal(await contract(), 11250000);
  assert.equal((await pay({ title: 'CO2', amountCents: 100, changeOrder: 'yes' })).status, 400);
  await call('alice', 'DELETE', `/api/payments/${share.id}`);
  assert.equal(await contract(), 11250000);
  await call('alice', 'DELETE', `/api/payments/${co.id}`);
  assert.equal(await contract(), 11000000);
});
