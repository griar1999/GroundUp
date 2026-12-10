// tests/attack.test.mjs
// The app as an attacker meets it. Instead of testing one route at a time, these tests walk EVERY route the
// server registers (app.routes), so a route added later is covered without anyone remembering to write a test.
// One company (Alpha) is filled with marked data (jobs, money, receipts, checks, and since 0055-0061 subs, bids, RFIs,
// submittals with a package, and a plan sheet); then four kinds of intruder try every route with Alpha's real ids:
//   * nobody signed in                      -> every /api route outside /api/public answers 401
//   * the owner of another company (Beta)   -> never sees Alpha's marked text or amounts, never changes Alpha's data
//   * Alpha crew limited to assigned jobs   -> never sees a job they are not on, nor any money
//   * Alpha crew who may see all jobs       -> never sees money (contract, payments, costs, receipts, checks)
// Why markers: the check is on the bytes of each answer, so a leak through any field, join, count or error
// message fails the test, not only the fields someone thought to assert on.
// Reads/writes: the in-memory test database only (tests/helpers.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MARK = 'ZZSECRET';
// Amounts in cents chosen so the digits cannot turn up by accident; also as the dollars a report might print.
const MONEY = ['7654321', '76543.21', '76,543.21', '1234567', '12345.67', '12,345.67', '2345678', '23456.78', '23,456.78', '3456789', '34567.89', '34,567.89'];
const MONEY_WORDS = [`${MARK} pay`, `${MARK} cost`, `${MARK} supply`, `${MARK} payee`, `${MARK} sub`, `${MARK} trade`];
// Office work crew do not see at all (RFIs and submittals need projects.edit, 0059 and 0060).
const OFFICE_WORDS = [`${MARK} rfi`, `${MARK} submittal`, `${MARK} spec`];

/** Every id that appears anywhere in an answer. */
const idsIn = (value) => [...new Set(JSON.stringify(value ?? '').match(UUID) ?? [])];

async function world() {
  const db = await freshDb();
  const reader = { configured: true, read: async () => ({ supplier: '', date: '', job: '', totalCents: 0, taxCents: 0, lines: [] }) };
  const t = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl'), dana: person('dana') }, { reader });
  const { call } = t;
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, jobScope] of [['carl', 'all'], ['dana', 'assigned']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role: 'crew', jobScope })).body;
    assert.equal((await call(who, 'POST', '/api/invitations/accept', { token: inv.token })).status, 200);
  }
  const ids = new Set();
  const keep = (res, what) => { assert.ok(res.status >= 200 && res.status < 300, `setup: ${what} (${res.status} ${JSON.stringify(res.body)})`); idsIn(res.body).forEach((id) => ids.add(id)); return res.body; };
  const client = keep(await call('alice', 'POST', '/api/clients', { name: `${MARK} client`, email: 'zzsecret@example.com' }), 'client');
  const job = keep(await call('alice', 'POST', '/api/projects', { name: `${MARK} job`, clientName: `${MARK} client`, address: `1 ${MARK} Street`, notes: `${MARK} notes` }), 'job');
  keep(await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 7654321, paymentStatusId: null }), 'contract');
  keep(await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: `${MARK} pay`, amountCents: 1234567 }), 'payment');
  keep(await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: `${MARK} cost`, amountCents: 2345678, paidBy: `${MARK} payee`, costDate: '2026-12-01' }), 'cost');
  keep(await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: `${MARK} step`, dueDate: null, dueTime: null }), 'step');
  keep(await call('alice', 'POST', '/api/supplier-receipts', { supplier: `${MARK} supply`, date: '2026-12-01', totalCents: 3456789, taxCents: 0, projectId: job.id, newCost: { paidBy: '' }, lines: [{ description: `${MARK} item`, qty: 1, unitCents: 3456789 }] }), 'receipt');
  keep(await call('alice', 'POST', '/api/checks', { payee: `${MARK} payee`, checkDate: '2026-12-01', amountCents: 2345678, checkNumber: '9001', projectId: job.id }), 'check');
  // The work added since (0055-0061): a sub and a trade out to bid, an RFI, a submittal with a package, and a plan
  // sheet with a scale and a mark, each marked, so the sweeps below cover their routes with real ids.
  const sub = keep(await call('alice', 'POST', '/api/subs', { name: `${MARK} sub`, email: 'zzsecret@example.com', trades: ['Electrical'] }), 'sub');
  keep(await call('alice', 'POST', `/api/projects/${job.id}/bid-packages`, { trade: `${MARK} trade`, scope: [`${MARK} item`] }), 'bid package');
  keep(await call('alice', 'POST', `/api/projects/${job.id}/rfis`, { subject: `${MARK} rfi`, question: `${MARK} question`, subId: sub.id }), 'rfi');
  const [submittal] = keep(await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { title: `${MARK} submittal`, requirements: `${MARK} spec`, subId: sub.id }), 'submittal');
  const raw = async (path, bytes) => t.app.request(path, { method: 'POST', headers: { 'x-test-user': 'alice', 'content-type': 'application/octet-stream' }, body: bytes });
  assert.equal((await raw(`/api/submittals/${submittal.id}/revisions?name=package.pdf`, new TextEncoder().encode('%PDF-1.4 ZZSECRET package'))).status, 200);
  const plansLabel = (await call('alice', 'GET', '/api/file-labels')).body.find((l) => l.legacyFolder === 'plans');
  const planFile = await (await raw(`/api/projects/${job.id}/files?labels=${plansLabel.id}&name=plans.pdf`, new TextEncoder().encode('%PDF-1.4 plans'))).json();
  ids.add(planFile.id);
  keep(await call('alice', 'PUT', `/api/files/${planFile.id}/sheets/1`, { pointsPerFoot: 18, scaleLabel: 'scale', marks: [{ kind: 'line', points: [[0, 0], [10, 10]], label: `${MARK} mark` }] }), 'plan sheet');
  for (const path of [`/api/projects/${job.id}/rfis`, `/api/projects/${job.id}/submittals`, `/api/projects/${job.id}/bid-packages`]) idsIn((await call('alice', 'GET', path)).body).forEach((id) => ids.add(id));
  // Whatever else Alpha's own screens load is fair game for ids too (members, labels, invoices, documents).
  for (const path of ['/api/members', '/api/settings/statuses', `/api/projects/${job.id}`, `/api/projects/${job.id}/payments`, `/api/projects/${job.id}/costs`, `/api/projects/${job.id}/receipt-items`, '/api/project-money', '/api/checks']) {
    idsIn((await call('alice', 'GET', path)).body).forEach((id) => ids.add(id));
  }
  // Every registered route once per method, with its :parameters named.
  const seen = new Set();
  const routes = t.app.routes.filter((r) => r.path.startsWith('/api/') && r.method !== 'ALL' && !seen.has(`${r.method} ${r.path}`) && seen.add(`${r.method} ${r.path}`));
  /** The addresses to try for one route: each of Alpha's ids in the first parameter, and the job's id or the same id in the rest. */
  const fill = (path) => {
    const params = path.match(/:[A-Za-z]+/g) ?? [];
    if (params.length === 0) return [path];
    const list = [...ids];
    const out = [];
    for (const a of list) {
      const first = path.replace(params[0], a);
      if (params.length === 1) out.push(first);
      // The rest: the job's id (the usual parent) and the same id again. Every pairing would take minutes for little gain.
      else for (const b of new Set([job.id, a])) out.push(params.slice(1).reduce((p, name) => p.replace(name, b), first));
    }
    return out;
  };
  const snapshot = async () => JSON.stringify(await Promise.all([`/api/projects/${job.id}`, `/api/projects/${job.id}/payments`, `/api/projects/${job.id}/costs`, `/api/projects/${job.id}/money`, `/api/projects/${job.id}/receipt-items`, '/api/checks', `/api/clients/${client.id}`, '/api/members',
    `/api/projects/${job.id}/rfis`, `/api/projects/${job.id}/submittals`, `/api/projects/${job.id}/bid-packages`, `/api/files/${planFile.id}/sheets`, '/api/subs'].map(async (p) => (await call('alice', 'GET', p)).body)));
  return { ...t, routes, fill, job, client, ids, snapshot };
}

test('nobody signed in: every route outside /api/public answers 401, whatever the method', async () => {
  const { app, routes } = await world();
  assert.ok(routes.length > 150, `the route list was read (${routes.length})`);
  for (const r of routes.filter((x) => !x.path.startsWith('/api/public/'))) {
    const path = r.path.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-000000000000');
    const res = await app.request(path, { method: r.method, headers: { 'content-type': 'application/json' }, body: ['GET', 'HEAD'].includes(r.method) ? undefined : '{}' });
    assert.equal(res.status, 401, `${r.method} ${r.path} without a session`);
  }
});

test('a signed-in person without two-factor is refused everywhere', async () => {
  const db = await freshDb();
  const { app } = testApp(db, { eve: person('eve', { mfa: false }) });
  for (const r of app.routes.filter((x) => x.path.startsWith('/api/') && !x.path.startsWith('/api/public/') && x.method !== 'ALL')) {
    const res = await app.request(r.path.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-000000000000'), { method: r.method, headers: { 'x-test-user': 'eve', 'content-type': 'application/json' }, body: ['GET', 'HEAD'].includes(r.method) ? undefined : '{}' });
    assert.equal(res.status, 403, `${r.method} ${r.path} without two-factor`);
  }
});

test('reading every route with another company\'s ids: no marked text, no amounts, for an outside owner or crew', async () => {
  const { call, routes, fill } = await world();
  const gets = routes.filter((r) => r.method === 'GET' && !r.path.startsWith('/api/public/'));
  const leaks = [];
  const look = async (who, banned, why) => {
    for (const r of gets) {
      for (const path of fill(r.path)) {
        const res = await call(who, 'GET', path);
        const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '');
        const hit = banned.find((b) => text.includes(b));
        if (hit) leaks.push(`${who} ${r.path}: "${hit}" (${why})`);
      }
    }
  };
  await look('bob', [MARK, 'zzsecret@example.com', ...MONEY], 'another company');
  await look('dana', [MARK, 'zzsecret@example.com', ...MONEY], 'crew not on the job');
  await look('carl', [...MONEY, ...MONEY_WORDS, ...OFFICE_WORDS], 'crew must not see money, subs, RFIs or submittals');
  assert.deepEqual([...new Set(leaks)], []);
});

test('writing to every route with another company\'s ids changes nothing of theirs', async () => {
  const { call, routes, fill, snapshot } = await world();
  const before = await snapshot();
  const writes = routes.filter((r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) && !r.path.startsWith('/api/public/') && /:[A-Za-z]+/.test(r.path));
  // Bodies an attacker would plausibly send: empty, and one that tries to rename, re-price, archive and re-own.
  const bodies = [{}, { name: 'HACKED', title: 'HACKED', description: 'HACKED', amountCents: 1, contractAmountCents: 1, isDone: true, archived: true, role: 'owner', status: 'disabled', companyId: '00000000-0000-4000-8000-000000000000', paidBy: 'HACKED', payee: 'HACKED', supplier: 'HACKED' }];
  for (const who of ['bob', 'dana']) {
    for (const r of writes) {
      for (const path of fill(r.path)) {
        for (const body of bodies) {
          const res = await call(who, r.method, path, r.method === 'DELETE' ? undefined : body);
          assert.ok(res.status < 500, `${who} ${r.method} ${path} must not crash the server (${res.status})`);
        }
      }
    }
  }
  assert.equal(await snapshot(), before, 'Alpha\'s job, money, costs, receipts, checks, client and members are exactly as they were');
});
