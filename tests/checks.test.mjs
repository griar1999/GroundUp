// tests/checks.test.mjs
// The check register (src/services/checks.js): owner-only like the rest of
// the money, tied to jobs, with receipts clipped on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withTenant } from '../src/db/tenant.js';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), dana: person('dana') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'crew' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', jobNumber: '2318' })).body;
  return { db, call, job };
}

const check = (extra = {}) => ({ checkDate: '2026-12-03', checkNumber: '2318', payee: 'ABC Flooring', amountCents: 1240000, category: 'Materials', description: 'Floor tile, deposit', invoice: '4471', ...extra });

test('checks are entered, tied to a job, changed and removed', async () => {
  const { call, job } = await setup();
  const made = await call('alice', 'POST', '/api/checks', check({ projectId: job.id }));
  assert.equal(made.status, 200);
  assert.deepEqual(
    [made.body.checkDate, made.body.checkNumber, made.body.payee, made.body.amountCents, made.body.category, made.body.invoice, made.body.projectName, made.body.jobNumber],
    ['2026-12-03', '2318', 'ABC Flooring', 1240000, 'Materials', '4471', 'UPS 6626', '2318'],
  );
  // A check may have no job; it is listed with none until assigned.
  const loose = (await call('alice', 'POST', '/api/checks', check({ checkNumber: 'ACH', payee: 'Home Depot', amountCents: 64018, checkDate: '2026-11-30' }))).body;
  assert.equal(loose.projectId, null);
  // Newest first.
  assert.deepEqual((await call('alice', 'GET', '/api/checks')).body.map((c) => c.payee), ['ABC Flooring', 'Home Depot']);
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}/checks`)).body.map((c) => c.payee), ['ABC Flooring']);
  // Assigning a job, and clearing it again.
  assert.equal((await call('alice', 'PATCH', `/api/checks/${loose.id}`, { projectId: job.id })).body.projectName, 'UPS 6626');
  assert.equal((await call('alice', 'PATCH', `/api/checks/${loose.id}`, { projectId: null })).body.projectId, null);

  for (const bad of [{ payee: ' ' }, { checkDate: '2026-02-31' }, { amountCents: -1 }, { amountCents: 12.5 }, { projectId: '00000000-0000-4000-8000-000000000000' }, { invoice: 'x'.repeat(61) }]) {
    assert.equal((await call('alice', 'POST', '/api/checks', check(bad))).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call('alice', 'POST', '/api/checks', { payee: 'No date', amountCents: 100 })).status, 400);

  assert.equal((await call('alice', 'DELETE', `/api/checks/${loose.id}`)).status, 204);
  assert.equal((await call('alice', 'DELETE', `/api/checks/${loose.id}`)).status, 404);
});

test('checks are money: hidden from crew and from other companies, in the API and the database', async () => {
  const { db, call, job } = await setup();
  const made = (await call('alice', 'POST', '/api/checks', check({ projectId: job.id }))).body;
  for (const [method, path, body] of [
    ['GET', '/api/checks'], ['GET', `/api/projects/${job.id}/checks`], ['GET', '/api/checks/attachments'],
    ['POST', '/api/checks', check()], ['PATCH', `/api/checks/${made.id}`, { payee: 'x' }], ['DELETE', `/api/checks/${made.id}`],
  ]) {
    assert.equal((await call('dana', method, path, body)).status, 403, `${method} ${path}`);
  }
  // Another company: nothing listed, nothing to change, and cannot use this company's job.
  assert.deepEqual((await call('bob', 'GET', '/api/checks')).body, []);
  assert.equal((await call('bob', 'PATCH', `/api/checks/${made.id}`, { payee: 'x' })).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/checks/${made.id}`)).status, 404);
  assert.equal((await call('bob', 'POST', '/api/checks', check({ projectId: job.id }))).status, 400);
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/checks`)).status, 404);

  // The database holds the line by itself for a crew member.
  const me = (await call('dana', 'GET', '/api/me')).body;
  const ctx = { companyId: me.current.companyId, userId: me.user.id, role: 'crew', permissions: me.current.permissions, jobScope: 'all' };
  await withTenant(db, ctx, async (tx) => {
    assert.equal((await tx.query('SELECT id FROM checks')).rows.length, 0);
  });
  await assert.rejects(
    withTenant(db, ctx, (tx) => tx.query("INSERT INTO checks (company_id, check_date, payee, amount_cents) VALUES ($1, '2026-12-03', 'x', 1)", [ctx.companyId])),
    /row-level security/,
  );
});

test('a receipt can be clipped to a check, with or without a job', async () => {
  const { call, job } = await setup();
  const onJob = (await call('alice', 'POST', '/api/checks', check({ projectId: job.id }))).body;
  const loose = (await call('alice', 'POST', '/api/checks', check({ payee: 'Home Depot' }))).body;
  const pdf = Buffer.from('%PDF-1.4 receipt', 'latin1').toString('base64');
  const a = await call('alice', 'POST', `/api/checks/${onJob.id}/attachments`, { fileName: 'receipt.pdf', fileBase64: pdf });
  assert.equal(a.status, 200);
  assert.equal(a.body.checkId, onJob.id);
  const b = (await call('alice', 'POST', `/api/checks/${loose.id}/attachments`, { fileName: 'receipt.pdf', fileBase64: pdf })).body;
  assert.deepEqual((await call('alice', 'GET', '/api/checks/attachments')).body.map((f) => f.checkId).sort(), [onJob.id, loose.id].sort());
  // Check files are money: crew cannot open them, and the job's file list for crew leaves them out.
  assert.equal((await call('dana', 'GET', `/api/attachments/${a.body.id}/file`)).status, 404);
  assert.deepEqual((await call('dana', 'GET', `/api/projects/${job.id}/attachments`)).body, []);
  assert.equal((await call('alice', 'GET', `/api/attachments/${b.id}/file`)).status, 200);
  assert.equal((await call('bob', 'POST', `/api/checks/${onJob.id}/attachments`, { fileName: 'x.pdf', fileBase64: pdf })).status, 404);
  // The job route cannot be used to reach a check.
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/attachments`, { ownerKind: 'check', ownerId: onJob.id, fileName: 'x.pdf', fileBase64: pdf })).status, 400);
  // Removing the check removes its files.
  await call('alice', 'DELETE', `/api/checks/${loose.id}`);
  assert.equal((await call('alice', 'GET', `/api/attachments/${b.id}/file`)).status, 404);
});

test('a check that is in the register and in QuickBooks is counted once', async () => {
  const { db, call, job } = await setup();
  // Two equal checks in the register on the same job, one a week after the other, and one other check.
  await call('alice', 'POST', '/api/checks', check({ projectId: job.id, checkNumber: '3001', amountCents: 500000, checkDate: '2026-12-01' }));
  await call('alice', 'POST', '/api/checks', check({ projectId: job.id, checkNumber: '3002', amountCents: 500000, checkDate: '2026-12-08' }));
  await call('alice', 'POST', '/api/checks', check({ projectId: job.id, checkNumber: '3003', amountCents: 70000, checkDate: '2026-12-02' }));
  const costs = async () => (await call('alice', 'GET', '/api/reports/money')).body.costs.filter((c) => c.projectId === job.id);
  const total = async () => (await costs()).reduce((sum, c) => sum + c.amountCents, 0);
  assert.equal(await total(), 1070000);

  // QuickBooks holds the first check too (same job, same amount, a day later), and a card charge of the same amount.
  const book = (id, kind, day, cents) => db.query(
    `INSERT INTO qb_costs (company_id, project_id, qb_id, kind, vendor, category, txn_date, amount_cents) SELECT company_id, id, $2, $3, 'ABC Flooring', 'Materials', $4, $5 FROM projects WHERE id = $1`,
    [job.id, id, kind, day, cents]);
  await book('check:1:1', 'check', '2026-12-02', 500000);
  await book('card:2:1', 'card', '2026-12-01', 70000);
  // The first register check and its QuickBooks twin are one payment; the card charge is not a check, so the 700 check still counts.
  assert.deepEqual((await costs()).map((c) => [c.source, c.amountCents]).sort(), [['books', 500000], ['books', 70000], ['check', 500000], ['check', 70000]]);
  assert.equal(await total(), 1140000);
  // The job's own list says which register check QuickBooks also holds: the earlier of the two equal ones.
  const listed = (await call('alice', 'GET', `/api/projects/${job.id}/checks`)).body;
  assert.deepEqual(listed.map((c) => [c.checkNumber, c.inBooks]).sort(), [['3001', true], ['3002', false], ['3003', false]]);
  // A QuickBooks check weeks away from the register's is a different payment.
  await book('check:3:1', 'check', '2027-02-01', 500000);
  assert.equal(await total(), 1640000);
});

test('a check for a company running cost has no job on purpose: tagged Company, not flagged No job', async () => {
  const { call } = await setup();
  await call('alice', 'POST', '/api/checks', check({ checkNumber: '3351', payee: 'The UPS Store', amountCents: 3028, category: ' payroll  TAX ' }));
  await call('alice', 'POST', '/api/checks', check({ checkNumber: '3360', payee: 'Some Crew', amountCents: 50000, category: 'Labor' }));
  const list = (await call('alice', 'GET', '/api/checks')).body;
  const by = (n) => list.find((c) => c.checkNumber === n);
  assert.equal(by('3351').companyExpense, true);
  assert.equal(by('3360').companyExpense, false, 'a job cost without a job is still a mistake');
  const rows = (await call('alice', 'GET', '/api/reports/money-out')).body.rows;
  const flags = (n) => rows.find((r) => r.checkNumber === n)?.flags ?? [];
  assert.ok(!flags('3351').includes('nojob'));
  assert.ok(flags('3360').includes('nojob'));
});

test('a crew paycheck with no job shows the jobs it paid, from labor sheet lines that add up to it exactly', async () => {
  const { db, call, job } = await setup();
  const other = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8166' })).body;
  const co = (await db.query("SELECT id FROM companies WHERE name = 'Alpha Builders'")).rows[0].id;
  const line = (project, person, cents, pay = '2026-03-19') => db.query(
    'INSERT INTO labor_lines (company_id, project_id, work_date, pay_date, person, paid_cents) VALUES ($1, $2, $3, $4, $5, $6)', [co, project, '2026-03-12', pay, person, cents]);
  await line(job.id, 'Ramon Rivera', 170808);
  await line(other.id, 'Ramon Rivera', 56936);
  await line(job.id, 'Someone Else', 56936);
  await call('alice', 'POST', '/api/checks', check({ checkNumber: '3062', payee: 'Ramon Rivera', amountCents: 227744, category: 'Labor', checkDate: '2026-03-19', description: '220x7.76-6842 220x2.59-8166' }));
  // Does not add up to any set of lines: still covered by the sheet, but no jobs are guessed.
  await call('alice', 'POST', '/api/checks', check({ checkNumber: '3059', payee: 'German Barreras', amountCents: 400099, category: 'Labor', checkDate: '2026-03-19', description: 'Art German' }));
  // Before the sheet's first line: not covered.
  await call('alice', 'POST', '/api/checks', check({ checkNumber: '2001', payee: 'Ramon Rivera', amountCents: 10000, category: 'Labor', checkDate: '2025-01-05' }));
  const list = (await call('alice', 'GET', '/api/checks')).body;
  const by = (n) => list.find((c) => c.checkNumber === n);
  assert.deepEqual(by('3062').splitJobs.map((j) => [j.name, j.cents]), [['UPS 6626', 170808], ['UPS 8166', 56936]]);
  assert.deepEqual([by('3059').laborSheet, by('3059').splitJobs], [true, null]);
  assert.equal(by('2001').laborSheet, undefined);
  assert.equal(by('3062').projectId, null, 'the check itself is not changed');
});
