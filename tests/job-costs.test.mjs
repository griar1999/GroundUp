// Money > Job costs (src/services/job-costs.js, GET /api/reports/job-costs):
// money in is taken from QuickBooks invoices when a job has them, else from
// Tectura's payment lines, never both; money out comes from Money out's
// count-once rows, split by source; spending with no job is overhead; only
// people who may see money get the report, and only their own company's.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { jobCosts } from '../src/services/job-costs.js';

test('each job: billed and collected from one place, costs by source, profit and margin; no-job spending is overhead', () => {
  const jobs = [{ id: 'a', name: 'UPS 8157' }, { id: 'b', name: 'Kitchen' }, { id: 'c', name: 'Empty', archived: true }];
  const money = {
    contracts: [{ projectId: 'a', contractCents: 1000000 }],
    // Job a has QuickBooks invoices: its typed payment line and receipt are the same money and are not added again.
    lines: [{ projectId: 'a', amountCents: 400000, billedOn: '2026-01-02' }, { projectId: 'b', amountCents: 300000, billedOn: '2026-02-01' }, { projectId: 'b', amountCents: 200000, billedOn: null }],
    income: [
      { projectId: 'a', amountCents: 400000, method: 'check' },
      { projectId: 'a', amountCents: 600000, method: 'books' },
      { projectId: 'b', amountCents: 350000, method: 'other' },
    ],
    openInvoices: [{ projectId: 'a', amountCents: 250000 }],
  };
  const rows = [
    { source: 'labor', projectId: 'a', amountCents: 200000, category: 'Labor', who: 'Sam', date: '2026-01-05' },
    { source: 'card', projectId: 'a', amountCents: 150000, category: 'Materials', who: 'HOME DEPOT', date: '2026-01-06' },
    { source: 'check', projectId: 'a', amountCents: 50000, category: 'Materials', who: 'Lumber Co', date: '2026-01-07' },
    { source: 'books', projectId: 'a', amountCents: 300000, category: 'Subcontractors', who: 'Sparks', date: '2026-01-08' },
    { source: 'cost', projectId: 'b', amountCents: 400000, category: 'Job costs', who: 'G', date: '2026-02-03' },
    { source: 'card', projectId: null, amountCents: 11988, category: 'Subscriptions', who: 'DROPBOX', date: '2026-09-27' },
    { source: 'check', projectId: 'gone', amountCents: 90000, category: 'Rent', who: 'Landlord', date: '2026-01-15' },
  ];
  const r = jobCosts({ jobs, money, rows });
  const a = r.jobs.find((j) => j.id === 'a');
  const b = r.jobs.find((j) => j.id === 'b');
  assert.deepEqual(r.jobs.map((j) => j.id), ['a', 'b'], 'a job with no money is left out');
  assert.deepEqual([a.billedFrom, a.billedCents, a.collectedCents, a.owedCents, a.contractCents], ['books', 850000, 600000, 250000, 1000000]);
  assert.deepEqual(a.costs, { labor: 200000, amex: 150000, checks: 50000, bills: 300000, typed: 0, subs: 0, total: 700000 });
  assert.equal(a.profitCents, 150000);
  assert.ok(Math.abs(a.margin - 150000 / 850000) < 1e-9);
  assert.deepEqual(a.categories[0], { name: 'Subcontractors', cents: 300000 });
  assert.deepEqual(a.categories.find((c) => c.name === 'Materials'), { name: 'Materials', cents: 200000 });
  // Job b has no QuickBooks invoices: billed lines only, and what was received; paid ahead is not owed.
  assert.deepEqual([b.billedFrom, b.billedCents, b.collectedCents, b.owedCents, b.profitCents], ['tectura', 300000, 350000, 0, -100000]);
  assert.deepEqual(r.overhead.costs, { labor: 0, amex: 11988, checks: 90000, bills: 0, typed: 0, subs: 0, total: 101988 });
  assert.deepEqual(r.totals.costs.total, 1100000);
  assert.equal(r.totals.billedCents, 1150000);
  assert.equal(r.amexThrough, '2026-09-27');
  assert.equal(jobCosts({ jobs: [{ id: 'x', name: 'X' }], money: { contracts: [], lines: [], income: [], openInvoices: [] }, rows: [{ source: 'cost', projectId: 'x', amountCents: 5, date: '2026-01-01' }] }).jobs[0].margin, null, 'nothing billed, no margin');
});

test('the report reads the company\'s own money, and only money people see it', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), cory: person('cory') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const crew = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'cory@example.com', role: 'crew' })).body;
  await call('cory', 'POST', '/api/invitations/accept', { token: crew.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8157' })).body;
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: 'Plane tickets', amountCents: 66000, costDate: '2026-01-16' })).status, 200);
  const pay = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Deposit', amountCents: 250000 })).body;
  await call('alice', 'PATCH', `/api/payments/${pay.id}`, { billedOn: '2026-01-10' });

  const res = await call('alice', 'GET', '/api/reports/job-costs');
  assert.equal(res.status, 200);
  const mine = res.body.jobs.find((j) => j.id === job.id);
  assert.deepEqual([mine.billedCents, mine.costs.typed, mine.costs.total, mine.profitCents], [250000, 66000, 66000, 184000]);
  assert.equal((await call('cory', 'GET', '/api/reports/job-costs')).status, 403, 'crew never see money');
  assert.deepEqual((await call('bob', 'GET', '/api/reports/job-costs')).body.jobs, [], 'another company sees none of it');
});
