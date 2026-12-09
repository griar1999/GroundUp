// tests/foundation.test.mjs
// Phase 1 checks: company separation, mandatory two-factor, roles, invitations,
// board labels and the audit log. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withTenant } from '../src/db/tenant.js';
import { can } from '../src/permissions.js';

async function twoCompanies() {
  const db = await freshDb();
  const sessions = {
    alice: person('alice'),
    bob: person('bob'),
    carl: person('carl'),
    nomfa: person('nomfa', { mfa: false }),
  };
  const { call } = testApp(db, sessions);
  const a = await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const b = await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  return { db, call, sessions, alphaId: a.body.company.id, betaId: b.body.company.id };
}

const ctxFor = async (call, user) => {
  const me = (await call(user, 'GET', '/api/me')).body;
  return { companyId: me.current.companyId, userId: me.user.id, role: me.current.role, permissions: me.current.permissions };
};

test('sign-in and two-factor are required on every route', async () => {
  const { call } = await twoCompanies();
  assert.equal((await call('stranger', 'GET', '/api/me')).status, 401);
  for (const [method, path] of [['GET', '/api/me'], ['GET', '/api/members'], ['POST', '/api/signup']]) {
    const res = await call('nomfa', method, path, method === 'POST' ? { companyName: 'X' } : undefined);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.body.error, 'two_factor_required');
  }
});

test('signup creates an owner and editable starter labels', async () => {
  const { call } = await twoCompanies();
  const me = (await call('alice', 'GET', '/api/me')).body;
  assert.equal(me.current.role, 'owner');
  assert.equal(me.current.companyName, 'Alpha Builders');
  assert.ok(me.current.permissions.includes('billing.manage'));
  const statuses = (await call('alice', 'GET', '/api/settings/statuses')).body;
  assert.ok(statuses.some((s) => s.kind === 'phase' && s.label === 'Punch List'));
  assert.ok(statuses.some((s) => s.kind === 'payment' && s.label === '50% Received'));
});

test('one company never sees another company through the API', async () => {
  const { call, betaId } = await twoCompanies();
  const members = (await call('alice', 'GET', '/api/members')).body;
  assert.deepEqual(members.map((m) => m.email), ['alice@example.com']);

  // Asking for a company you do not belong to is refused, not honoured.
  const spoof = await call('alice', 'GET', '/api/members', undefined, { 'x-company-id': betaId });
  assert.equal(spoof.status, 403);
  assert.equal(spoof.body.error, 'not_a_member');

  // Bob's label id does not exist as far as Alice's company is concerned.
  const bobStatus = (await call('bob', 'GET', '/api/settings/statuses')).body[0];
  assert.equal((await call('alice', 'PATCH', `/api/settings/statuses/${bobStatus.id}`, { label: 'Hacked' })).status, 404);
  assert.equal((await call('alice', 'DELETE', `/api/settings/statuses/${bobStatus.id}`)).status, 404);
  assert.ok((await call('bob', 'GET', '/api/settings/statuses')).body.some((s) => s.id === bobStatus.id && s.label === bobStatus.label));
});

test('the database itself blocks cross-company access, even for unfiltered queries', async () => {
  const { db, call, betaId } = await twoCompanies();
  const ctx = await ctxFor(call, 'alice');
  await withTenant(db, ctx, async (tx) => {
    // No WHERE clauses: row-level security alone must do the filtering.
    assert.equal((await tx.query('SELECT name FROM companies')).rows.length, 1);
    assert.equal((await tx.query('SELECT * FROM memberships')).rows.length, 1);
    assert.deepEqual((await tx.query('SELECT email FROM users')).rows, [{ email: 'alice@example.com' }]);
    assert.ok((await tx.query('SELECT * FROM status_options')).rows.every((r) => r.company_id === ctx.companyId));
    assert.equal((await tx.query('UPDATE status_options SET label = label WHERE company_id = $1', [betaId])).affectedRows ?? 0, 0);
    assert.equal((await tx.query('UPDATE companies SET name = $1', ['Renamed'])).affectedRows, 1);
  });
  // Writing a row into another company is rejected outright.
  await assert.rejects(
    withTenant(db, ctx, (tx) => tx.query("INSERT INTO status_options (company_id, kind, label) VALUES ($1, 'phase', 'Planted')", [betaId])),
    /row-level security/,
  );
  await assert.rejects(
    withTenant(db, ctx, (tx) => tx.query("INSERT INTO memberships (company_id, user_id, role) VALUES ($1, $2, 'owner')", [betaId, ctx.userId])),
    /row-level security/,
  );
  const beta = (await call('bob', 'GET', '/api/me')).body.current;
  assert.equal(beta.companyName, 'Beta Construction');
});

test('the audit log cannot be edited or erased by the application', async () => {
  const { db, call } = await twoCompanies();
  const ctx = await ctxFor(call, 'alice');
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query('DELETE FROM audit_log')), /permission denied/);
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query("UPDATE audit_log SET action = 'x'")), /permission denied/);
});

test('withTenant refuses a malformed context', async () => {
  const { db } = await twoCompanies();
  await assert.rejects(withTenant(db, { companyId: "x' OR 1=1", userId: 'y', role: 'owner' }, async () => {}), /invalid tenant context/);
  await assert.rejects(withTenant(db, { companyId: crypto.randomUUID(), userId: crypto.randomUUID(), role: 'admin' }, async () => {}), /invalid tenant context/);
});

test('invitations: only the invited email can accept, once, into the right role', async () => {
  const { call, sessions } = await twoCompanies();
  sessions.dana = person('dana');
  const inv = await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'Dana@Example.com', role: 'crew' });
  assert.equal(inv.status, 200);
  assert.match(inv.body.token, /^[0-9a-f]{64}$/);

  // Someone else holding the link cannot use it.
  assert.equal((await call('carl', 'POST', '/api/invitations/accept', { token: inv.body.token })).status, 400);
  assert.equal((await call('dana', 'POST', '/api/invitations/accept', { token: 'f'.repeat(64) })).status, 400);

  const ok = await call('dana', 'POST', '/api/invitations/accept', { token: inv.body.token });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.role, 'crew');
  assert.equal((await call('dana', 'POST', '/api/invitations/accept', { token: inv.body.token })).status, 400);
  assert.equal((await call('alice', 'GET', '/api/members')).body.length, 2);
  assert.equal((await call('alice', 'GET', '/api/invitations')).body.length, 0);
});

test('roles: crew see the team and labels but cannot manage anything', async () => {
  const { call, sessions } = await twoCompanies();
  sessions.dana = person('dana');
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'crew' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });

  const me = (await call('dana', 'GET', '/api/me')).body;
  assert.equal(me.current.role, 'crew');
  assert.ok(!me.current.permissions.includes('financials.view'));
  assert.equal((await call('dana', 'GET', '/api/members')).status, 200);
  assert.equal((await call('dana', 'GET', '/api/settings/statuses')).status, 200);

  assert.equal((await call('dana', 'POST', '/api/invitations', { mobile: '5035550100', email: 'x@example.com', role: 'owner' })).status, 403);
  assert.equal((await call('dana', 'POST', '/api/settings/statuses', { kind: 'phase', label: 'Mine' })).status, 403);
  assert.equal((await call('dana', 'GET', '/api/audit')).status, 403);
  const danaMembership = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'dana@example.com');
  assert.equal((await call('dana', 'PATCH', `/api/members/${danaMembership.id}`, { role: 'owner' })).status, 403);
});

test('roles are enforced in the database too, not only in the API', async () => {
  const { db, call, sessions } = await twoCompanies();
  sessions.dana = person('dana');
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'crew' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });
  const ctx = await ctxFor(call, 'dana');
  await withTenant(db, ctx, async (tx) => {
    assert.equal((await tx.query("UPDATE memberships SET role = 'owner'")).affectedRows, 0);
    assert.equal((await tx.query('DELETE FROM status_options')).affectedRows, 0);
    assert.equal((await tx.query('SELECT * FROM audit_log')).rows.length, 0);
    assert.equal((await tx.query('SELECT * FROM invitations')).rows.length, 0);
  });
  assert.equal(can('crew', 'financials.view'), false);
  assert.equal(can('pm', 'financials.view'), false);
  assert.equal(can('office', 'financials.view'), false);
  assert.equal(can('owner', 'financials.view'), true);
  assert.equal(can('nobody', 'projects.view'), false);
});

test('members: owner can change roles and disable, but the last owner is protected', async () => {
  const { call, sessions } = await twoCompanies();
  sessions.dana = person('dana');
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'pm' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });
  const list = (await call('alice', 'GET', '/api/members')).body;
  const alice = list.find((m) => m.email === 'alice@example.com');
  const dana = list.find((m) => m.email === 'dana@example.com');

  const demote = await call('alice', 'PATCH', `/api/members/${alice.id}`, { role: 'office' });
  assert.equal(demote.status, 409);
  assert.equal(demote.body.error, 'last_owner');
  assert.equal((await call('alice', 'PATCH', `/api/members/${alice.id}`, { status: 'disabled' })).status, 409);
  assert.equal((await call('alice', 'GET', '/api/me')).body.current.role, 'owner');

  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { role: 'office' })).body.role, 'office');
  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { status: 'disabled' })).status, 200);
  // A disabled member is locked out of the company immediately.
  assert.equal((await call('dana', 'GET', '/api/members')).status, 403);
  assert.equal((await call('alice', 'PATCH', '/api/members/not-a-uuid', { role: 'pm' })).status, 404);
});

test('board labels: add, rename, reject duplicates and bad input', async () => {
  const { call } = await twoCompanies();
  const made = await call('alice', 'POST', '/api/settings/statuses', { kind: 'phase', label: 'Framing', color: '#112233' });
  assert.equal(made.status, 200);
  assert.equal((await call('alice', 'POST', '/api/settings/statuses', { kind: 'phase', label: 'Framing' })).status, 409);
  assert.equal((await call('alice', 'POST', '/api/settings/statuses', { kind: 'nope', label: 'A' })).status, 400);
  assert.equal((await call('alice', 'POST', '/api/settings/statuses', { kind: 'phase', label: '  ' })).status, 400);
  assert.equal((await call('alice', 'POST', '/api/settings/statuses', { kind: 'phase', label: 'B', color: 'red' })).status, 400);
  const renamed = await call('alice', 'PATCH', `/api/settings/statuses/${made.body.id}`, { label: 'Rough Framing', isClosed: true });
  assert.equal(renamed.body.label, 'Rough Framing');
  assert.equal(renamed.body.isClosed, true);
  assert.equal((await call('alice', 'DELETE', `/api/settings/statuses/${made.body.id}`)).status, 204);
  // The same label can exist in both companies without colliding.
  assert.equal((await call('bob', 'POST', '/api/settings/statuses', { kind: 'phase', label: 'Framing' })).status, 200);
});

test('audit log records changes and only owners of that company can read them', async () => {
  const { call } = await twoCompanies();
  await call('alice', 'POST', '/api/settings/statuses', { kind: 'phase', label: 'Framing' });
  const log = (await call('alice', 'GET', '/api/audit')).body;
  assert.deepEqual(log.map((e) => e.action), ['status.created', 'company.created']);
  assert.equal(log[0].actor_email, 'alice@example.com');
  const bobLog = (await call('bob', 'GET', '/api/audit')).body;
  assert.deepEqual(bobLog.map((e) => e.action), ['company.created']);
});

test('a person in two companies must say which one, and gets the right role in each', async () => {
  const { call, alphaId, betaId } = await twoCompanies();
  const inv = (await call('bob', 'POST', '/api/invitations', { mobile: '5035550100', email: 'alice@example.com', role: 'crew' })).body;
  assert.equal((await call('alice', 'POST', '/api/invitations/accept', { token: inv.token })).status, 200);
  assert.equal((await call('alice', 'GET', '/api/members')).status, 409);
  const inBeta = (await call('alice', 'GET', '/api/me', undefined, { 'x-company-id': betaId })).body;
  assert.equal(inBeta.current.role, 'crew');
  assert.equal((await call('alice', 'GET', '/api/audit', undefined, { 'x-company-id': betaId })).status, 403);
  assert.equal((await call('alice', 'GET', '/api/audit', undefined, { 'x-company-id': alphaId })).status, 200);
});

test('requests from another website are refused; API responses are not cached', async () => {
  const { call } = await twoCompanies();
  const res = await call('alice', 'POST', '/api/settings/statuses', { kind: 'phase', label: 'Evil' }, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'cross_site_request');
  assert.equal((await call('alice', 'GET', '/api/me')).headers.get('cache-control'), 'no-store');
  assert.equal((await call('alice', 'POST', '/api/signup', undefined)).status, 400);
});

test('money is owner-only until an owner grants it to a specific person', async () => {
  const { db, call, sessions } = await twoCompanies();
  sessions.dana = person('dana');
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'office' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });
  const dana = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'dana@example.com');

  let me = (await call('dana', 'GET', '/api/me')).body.current;
  assert.ok(!me.permissions.includes('financials.view'));
  assert.equal((await call('dana', 'GET', '/api/audit')).status, 403);

  // Granting "edit" brings "view" with it; the title is free text.
  const granted = await call('alice', 'PATCH', `/api/members/${dana.id}`, { title: 'Bookkeeper', grants: ['financials.edit', 'audit.view'] });
  assert.equal(granted.status, 200);
  assert.deepEqual(granted.body.grants, ['financials.view', 'financials.edit', 'audit.view']);
  assert.equal(granted.body.title, 'Bookkeeper');

  me = (await call('dana', 'GET', '/api/me')).body.current;
  assert.ok(me.permissions.includes('financials.view') && me.permissions.includes('financials.edit'));
  assert.equal((await call('dana', 'GET', '/api/audit')).status, 200);
  // The database agrees: the audit log is now readable inside Dana's transaction.
  const ctx = await ctxFor(call, 'dana');
  await withTenant(db, ctx, async (tx) => assert.ok((await tx.query('SELECT * FROM audit_log')).rows.length > 0));

  // Grants never let someone manage access, and cannot include owner-only powers.
  assert.equal((await call('dana', 'PATCH', `/api/members/${dana.id}`, { grants: ['financials.view', 'settings.manage'] })).status, 403);
  assert.equal((await call('dana', 'POST', '/api/invitations', { mobile: '5035550100', email: 'x@example.com', role: 'crew' })).status, 403);
  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { grants: ['members.manage'] })).status, 400);
  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { grants: ['billing.manage'] })).status, 400);
  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { grants: 'financials.view' })).status, 400);

  // Removing the grants takes the access away again.
  assert.deepEqual((await call('alice', 'PATCH', `/api/members/${dana.id}`, { grants: [] })).body.grants, []);
  assert.equal((await call('dana', 'GET', '/api/audit')).status, 403);
  await assert.rejects(withTenant(db, { ...ctx, permissions: ['not.real'] }, async () => {}), /invalid tenant context/);
});

test('signup stores optional company details and refuses bad ones', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { dana: person('dana') });
  const full = await call('dana', 'POST', '/api/signup', {
    companyName: 'Delta Interiors',
    phone: ' 559-555-0100 ',
    addressLine: '12 Main St',
    city: 'Visalia',
    region: 'CA',
    postalCode: '93291',
    licenseNumber: '1234567',
    trade: 'Tenant improvement',
    // Fields the API does not name must not reach the database.
    name: 'ignored',
    id: '00000000-0000-4000-8000-000000000000',
  });
  assert.equal(full.status, 201);
  const row = (await db.query('SELECT * FROM companies WHERE id = $1', [full.body.company.id])).rows[0];
  assert.equal(row.name, 'Delta Interiors');
  assert.equal(row.phone, '559-555-0100', 'details are trimmed');
  assert.deepEqual(
    [row.address_line, row.city, row.region, row.postal_code, row.license_number, row.trade],
    ['12 Main St', 'Visalia', 'CA', '93291', '1234567', 'Tenant improvement'],
  );

  // The name alone is still enough.
  const minimal = await call('dana', 'POST', '/api/signup', { companyName: 'Echo Builders' });
  assert.equal(minimal.status, 201);
  assert.equal((await db.query('SELECT phone FROM companies WHERE id = $1', [minimal.body.company.id])).rows[0].phone, '');

  for (const bad of [{ phone: 'x'.repeat(31) }, { trade: 'x'.repeat(61) }, { city: 42 }, { postalCode: { a: 1 } }]) {
    const res = await call('dana', 'POST', '/api/signup', { companyName: 'Bad Co', ...bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal(res.body.error, 'invalid_company_details');
  }
  assert.equal((await db.query("SELECT count(*)::int AS n FROM companies WHERE name = 'Bad Co'")).rows[0].n, 0);
});

test('company details: owners edit them, office can read, nobody else', async () => {
  const { call, sessions } = await twoCompanies();
  sessions.olga = person('olga');
  sessions.dana = person('dana');
  for (const [who, role] of [['olga', 'office'], ['dana', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const saved = await call('alice', 'PATCH', '/api/company', { companyName: ' Alpha Builders Inc ', phone: '559-555-0100', city: 'Visalia' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.name, 'Alpha Builders Inc');
  assert.equal(saved.body.city, 'Visalia');
  assert.equal((await call('alice', 'GET', '/api/me')).body.current.companyName, 'Alpha Builders Inc');
  assert.equal((await call('alice', 'PATCH', '/api/company', { companyName: '' })).status, 400);
  assert.equal((await call('alice', 'PATCH', '/api/company', { companyName: 'A', phone: 'x'.repeat(31) })).status, 400);

  assert.equal((await call('olga', 'GET', '/api/company')).body.phone, '559-555-0100');
  assert.equal((await call('olga', 'PATCH', '/api/company', { companyName: 'Taken over' })).status, 403);
  assert.equal((await call('dana', 'GET', '/api/company')).status, 403);
  // Bob's company is untouched and Alice only ever sees her own.
  assert.equal((await call('bob', 'GET', '/api/company')).body.name, 'Beta Construction');
  assert.ok((await call('alice', 'GET', '/api/audit')).body.some((a) => a.action === 'company.updated'));
});
