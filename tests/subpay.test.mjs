// Payments to subs and subcontracts added without a bid (src/services/subpay.js): what is paid, held and left;
// retainage releases capped at what is held; what can be changed or removed; the printable wording; job costs count
// each payment once beside the check register; money people only, and never across companies.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  const sub = (await call('alice', 'POST', '/api/subs', { name: 'Sparky Electric', trades: ['Electrical'] })).body;
  return { call, job, sub };
}

test('a subcontract added without a bid, paid with retainage, released, and what is left', async () => {
  const { call, job, sub } = await setup();
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/subcontracts`, { subId: sub.id, amountCents: 1000000 })).body.error, 'invalid_subcontract');
  const sc = (await call('alice', 'POST', `/api/projects/${job.id}/subcontracts`, { subId: sub.id, trade: 'Electrical', scope: 'Service & panel\nLighting', amountCents: 1000000, retainagePct: 10 })).body;
  assert.deepEqual([sc.trade, sc.totalCents, sc.paidCents, sc.heldCents, sc.leftCents, sc.retainagePct], ['Electrical', 1000000, 0, 0, 1000000, 10]);

  // A change order, then two payments with 10% held back of what was billed.
  await call('alice', 'POST', `/api/subcontracts/${sc.id}/changes`, { title: 'Extra circuits', amountCents: 50000 });
  let paid = (await call('alice', 'POST', `/api/subcontracts/${sc.id}/payments`, { paidOn: '2026-12-01', amountCents: 450000, retainageCents: 50000, method: 'check', reference: '1042' })).body.subcontract;
  paid = (await call('alice', 'POST', `/api/subcontracts/${sc.id}/payments`, { paidOn: '2026-12-15', amountCents: 270000, retainageCents: 30000 })).body.subcontract;
  assert.deepEqual([paid.totalCents, paid.paidCents, paid.heldCents, paid.leftCents], [1050000, 720000, 80000, 330000]);
  // A release can't be more than is held.
  assert.equal((await call('alice', 'POST', `/api/subcontracts/${sc.id}/payments`, { paidOn: '2026-12-20', amountCents: 90000, release: true })).status, 400);
  paid = (await call('alice', 'POST', `/api/subcontracts/${sc.id}/payments`, { paidOn: '2026-12-20', amountCents: 80000, release: true })).body.subcontract;
  assert.deepEqual([paid.paidCents, paid.heldCents, paid.leftCents], [800000, 0, 250000]);

  const page = (await call('alice', 'GET', `/api/subcontracts/${sc.id}`)).body;
  assert.equal(page.payments.length, 3);
  assert.equal(page.changes.length, 1);
  assert.equal(page.payments.at(-1).reference, '1042');
  // A payment typed by mistake comes off.
  const after = (await call('alice', 'DELETE', `/api/subcontract-payments/${page.payments[0].id}`)).body;
  assert.equal(after.paidCents, 720000);

  // The printable subcontract lists the typed scope.
  const w = (await call('alice', 'GET', `/api/subcontracts/${sc.id}/wording`)).body;
  assert.match(w.body, /for Electrical work on UPS 6626/);
  assert.match(w.body, /- Service & panel\n- Lighting/);

  // Terms of a direct one can change; with payments it can't be removed.
  assert.equal((await call('alice', 'PATCH', `/api/subcontracts/${sc.id}`, { amountCents: 1100000, retainagePct: 5 })).body.amountCents, 1100000);
  assert.equal((await call('alice', 'PATCH', `/api/subcontracts/${sc.id}`, { retainagePct: 60 })).status, 400);
  assert.equal((await call('alice', 'DELETE', `/api/subcontracts/${sc.id}`)).status, 400);
  const spare = (await call('alice', 'POST', `/api/projects/${job.id}/subcontracts`, { subId: sub.id, trade: 'Low voltage', amountCents: 5000 })).body;
  assert.equal((await call('alice', 'DELETE', `/api/subcontracts/${spare.id}`)).status, 204);

  // The job's list and the sub's Payments.
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/subcontracts`)).body.length, 1);
  const bySub = (await call('alice', 'GET', `/api/subs/${sub.id}/payments`)).body;
  assert.deepEqual(bySub.map((x) => [x.jobName, x.paidCents]), [['UPS 6626', 720000]]);

  // Money people only, own company only.
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/subcontracts`)).status, 403);
  assert.equal((await call('bob', 'GET', `/api/subcontracts/${sc.id}`)).status, 404);
  assert.equal((await call('bob', 'POST', `/api/subcontracts/${sc.id}/payments`, { paidOn: '2026-12-01', amountCents: 100 })).status, 404);
});

test('job costs count a sub payment once: the register check wins when both hold it', async () => {
  const { call, job, sub } = await setup();
  const sc = (await call('alice', 'POST', `/api/projects/${job.id}/subcontracts`, { subId: sub.id, trade: 'Electrical', amountCents: 1000000 })).body;
  await call('alice', 'POST', `/api/subcontracts/${sc.id}/payments`, { paidOn: '2026-12-01', amountCents: 450000, reference: '1042' });
  await call('alice', 'POST', `/api/subcontracts/${sc.id}/payments`, { paidOn: '2026-12-10', amountCents: 200000 });
  // The first payment is also in the register (two days later, same check number); a different check stays apart.
  assert.equal((await call('alice', 'POST', '/api/checks', { checkDate: '2026-12-03', checkNumber: '1042', payee: 'Sparky Electric', amountCents: 450000, projectId: job.id })).status, 200);
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-12-11', checkNumber: '1050', payee: 'Lumber Co', amountCents: 300000, projectId: job.id });
  const out = (await call('alice', 'GET', '/api/reports/money-out')).body.rows.filter((r) => r.projectId === job.id);
  assert.deepEqual(out.map((r) => [r.source, r.amountCents]).sort(), [['check', 300000], ['check', 450000], ['sub', 200000]]);
  const sp = out.find((r) => r.source === 'sub');
  assert.equal(sp.title, 'Sparky Electric');
  assert.equal(sp.category, 'Subcontractors');
  const costs = (await call('alice', 'GET', '/api/reports/job-costs')).body;
  const line = costs.jobs.find((j) => j.id === job.id);
  assert.equal(line.costs.subs, 200000);
  assert.equal(line.costs.checks, 750000);
  // The register check that already matches a payment is not offered again on the payment sheet.
  const page = (await call('alice', 'GET', `/api/subcontracts/${sc.id}`)).body;
  assert.deepEqual(page.checks.map((k) => k.checkNumber), ['1050']);
});
