// Subcontractor bids (0055; src/services/subs.js, src/services/bids.js): the subs list and its history; a bid
// package per trade; invites on private links; the sub's page (view, drawings, send a bid, decline); a bid typed in
// by the company; the comparison (plugs, leveled and expected totals, change-order history counting toward the
// recommendation, insurance); the award (split, subcontracts, estimate line); the subcontract sent to sign and its
// change orders. Money only, one company only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

const STROKES = [[[10, 10], [40, 60], [80, 20], [120, 70], [160, 30]], [[200, 40], [240, 80], [280, 40], [320, 90]]];
const SCOPE = ['Service & panel', 'Feeders & branch circuits', 'Outlets (120)', 'Lighting install (210)', 'Fire alarm', 'Low voltage / data', 'Permit'];

async function setup() {
  const db = await freshDb();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Chino Retail TI' })).body;
  const sub = async (name, more = {}) => (await call('alice', 'POST', '/api/subs', { name, trades: ['Electrical'], email: `${name.split(' ')[0].toLowerCase()}@subs.example`, ...more })).body;
  const client = async (method, path, body) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : null };
  };
  return { db, call, client, job, sub };
}

const pricesFor = (scope, list) => Object.fromEntries(scope.map((s, i) => [s.key, list[i]]).filter(([, v]) => v !== undefined));

test('subs: a list with trades and insurance; money only, one company; never deleted, only archived', async () => {
  const { call, sub } = await setup();
  const a = await sub('Bright Electric Inc', { preferred: true, coiExpires: '2027-06-30', license: 'C-10 123' });
  assert.deepEqual([a.name, a.trades, a.preferred, a.coRate, a.coHistory, a.bidsIn], ['Bright Electric Inc', ['Electrical'], true, 0.03, false, 0]);
  assert.equal((await call('alice', 'POST', '/api/subs', { name: 'bright electric inc' })).status, 409);
  assert.equal((await call('alice', 'POST', '/api/subs', { name: 'X', email: 'nope' })).status, 400);
  assert.equal((await call('pam', 'GET', '/api/subs')).status, 403);
  assert.equal((await call('pam', 'POST', '/api/subs', { name: 'Y' })).status, 403);
  assert.deepEqual((await call('bob', 'GET', '/api/subs')).body, []);
  assert.equal((await call('bob', 'PUT', `/api/subs/${a.id}`, { name: 'Mine' })).status, 404);
  assert.equal((await call('alice', 'PUT', `/api/subs/${a.id}`, { name: 'Bright Electric Inc', trades: ['Electrical', 'Low voltage'], preferred: true })).body.trades.length, 2);
  assert.equal((await call('alice', 'POST', `/api/subs/${a.id}/archive`, { archived: true })).status, 204);
  assert.equal((await call('alice', 'GET', '/api/subs')).body.length, 0);
  assert.equal((await call('alice', 'GET', '/api/subs?archived=1')).body.length, 1);
});

test('a trade is bid: invites, the sub page, typed bids, the comparison with plugs and change-order history, the award', async () => {
  const { db, call, client, job, sub } = await setup();
  const bright = await sub('Bright Electric Inc', { preferred: true });
  const volt = await sub('Volt Pro Electric');
  const apex = await sub('Apex Electrical');
  const metro = await sub('Metro Power', { coiExpires: '2020-01-01' });
  // Volt Pro's history: one past subcontract of $100,000 with $11,400 of change orders (11.4%).
  const old = (await call('alice', 'POST', '/api/projects', { name: 'Old job' })).body;
  const op = (await call('alice', 'POST', `/api/projects/${old.id}/bid-packages`, { trade: 'Electrical', scope: ['All'] })).body;
  const oi = (await call('alice', 'POST', `/api/bid-packages/${op.id}/invites`, { subIds: [volt.id] })).body.invites[0];
  await call('alice', 'PUT', `/api/bid-invites/${oi.inviteId}`, { prices: { k1: 10000000 } });
  const oldAward = (await call('alice', 'POST', `/api/bid-packages/${op.id}/award`, { inviteId: oi.inviteId })).body;
  assert.equal((await call('alice', 'POST', `/api/subcontracts/${oldAward.subcontracts[0].id}/changes`, { title: 'Extra circuits', amountCents: 1140000, changeDate: '2026-11-01' })).status, 204);

  // The job's estimate, so the award lands on it.
  await call('alice', 'POST', `/api/projects/${job.id}/estimate`, { template: 'blank' });
  const B = `/api/projects/${job.id}/bid-packages`;
  assert.equal((await call('pam', 'POST', B, { trade: 'Electrical', scope: SCOPE })).status, 403);
  assert.equal((await call('alice', 'POST', B, { trade: 'Electrical', scope: [] })).status, 400);
  const pkg = (await call('alice', 'POST', B, { trade: 'Electrical', scope: SCOPE, dueAt: '2030-01-08T22:00:00Z', scheduleWeeks: 8 })).body;
  const P = `/api/bid-packages/${pkg.id}`;
  const sent = (await call('alice', 'POST', `${P}/invites`, { subIds: [bright.id, volt.id, apex.id, metro.id] })).body;
  assert.equal(sent.invites.length, 4);
  assert.ok(sent.invites.every((i) => /^[A-Za-z0-9_-]{43}$/.test(i.token)));
  assert.ok(!JSON.stringify((await db.query('SELECT * FROM bid_invites')).rows).includes(sent.invites[0].token), 'only a scrambled copy of the link is stored');
  const tok = (name) => sent.invites.find((i) => i.subName === name).token;
  const scope = (await call('alice', 'GET', B)).body[0].scope;

  // The sub's page: no login; sees only their trade; sends a bid; another link sees nothing of it.
  const view = (await client('GET', `/api/public/bid/${tok('Bright Electric Inc')}`)).body;
  assert.deepEqual([view.trade, view.jobName, view.scope.length, view.bid], ['Electrical', 'Chino Retail TI', 7, null]);
  assert.equal((await client('GET', '/api/public/bid/' + 'x'.repeat(43))).status, 404);
  assert.equal((await client('POST', `/api/public/bid/${tok('Bright Electric Inc')}`, { prices: { nope: 1 } })).status, 400);
  // Bright excludes fire alarm.
  assert.equal((await client('POST', `/api/public/bid/${tok('Bright Electric Inc')}`, { prices: pricesFor(scope, [4200000, 6150000, 1860000, 3120000, null, 1480000, 240000]), exclusions: 'Fire alarm by others', scheduleWeeks: 8 })).status, 200);
  // Volt leaves out fire alarm and low voltage; 10 weeks against 8.
  assert.equal((await client('POST', `/api/public/bid/${tok('Volt Pro Electric')}`, { prices: pricesFor(scope, [3980000, 5820000, 1710000, 2990000, null, null, 240000]), scheduleWeeks: 10 })).status, 200);
  // Apex prices everything; typed in by the company from the quote they e-mailed.
  assert.equal((await call('pam', 'PUT', `/api/bid-invites/${sent.invites.find((i) => i.subName === 'Apex Electrical').inviteId}`, { prices: {} })).status, 403);
  assert.equal((await call('alice', 'PUT', `/api/bid-invites/${sent.invites.find((i) => i.subName === 'Apex Electrical').inviteId}`, { prices: pricesFor(scope, [4500000, 6480000, 1990000, 3360000, 1590000, 1250000, 240000]) })).status, 204);
  // Metro's insurance has run out: their (lowest) bid is shown but not recommended.
  await client('POST', `/api/public/bid/${tok('Metro Power')}`, { prices: pricesFor(scope, [1000000, 1000000, 1000000, 1000000, 1000000, 1000000, 100000]) });

  const lv = (await call('alice', 'GET', `${P}/level`)).body;
  const by = (name) => lv.bidders.find((b) => b.name === name);
  assert.deepEqual([by('Bright Electric Inc').rawCents, by('Bright Electric Inc').leveledCents], [17050000, 17050000 + 1590000]);
  assert.deepEqual([by('Volt Pro Electric').rawCents, by('Volt Pro Electric').leveledCents, by('Volt Pro Electric').plugged.length], [14740000, 14740000 + 1590000 + 1250000, 2]);
  assert.equal(by('Volt Pro Electric').cells[scope[5].key].plugCents, 1250000);
  assert.deepEqual([by('Volt Pro Electric').coRate, by('Volt Pro Electric').slow, by('Bright Electric Inc').coRate], [0.114, true, 0.03]);
  assert.equal(by('Volt Pro Electric').expectedCents, Math.round(17580000 * 1.114));
  assert.equal(by('Metro Power').coiOk, false);
  // Volt is lowest leveled ($175,800) but its change-order history makes Bright the lowest expected.
  assert.equal(lv.recommendation.name, 'Bright Electric Inc');
  assert.deepEqual(lv.recommendation.splits.map((s) => [s.name, s.cents]), [['Apex Electrical', 1590000]]);
  assert.equal(lv.items.find((i) => i.key === scope[0].key).lowCents, 1000000);
  assert.equal((await call('pam', 'GET', `${P}/level`)).status, 403);
  assert.equal((await call('bob', 'GET', `${P}/level`)).status, 404);

  // Award: Bright for what it priced, the fire alarm to Apex; both land on the estimate as sub bids.
  const done = (await call('alice', 'POST', `${P}/award`, { inviteId: lv.recommendation.inviteId })).body;
  assert.deepEqual(done.subcontracts.map((s) => [s.subName, s.amountCents]), [['Bright Electric Inc', 17050000], ['Apex Electrical', 1590000]]);
  assert.equal((await call('alice', 'POST', `${P}/award`, { inviteId: lv.recommendation.inviteId })).status, 409);
  assert.equal((await client('POST', `/api/public/bid/${tok('Volt Pro Electric')}`, { prices: { [scope[0].key]: 1 } })).status, 409);
  const est = (await call('alice', 'GET', `/api/projects/${job.id}/estimate`)).body.estimate;
  assert.deepEqual(est.lines.map((l) => [l.item, l.bidCents, l.source]), [['Electrical: Bright Electric Inc', 17050000, 'sub'], ['Electrical: Apex Electrical', 1590000, 'sub']]);
  assert.equal((await call('alice', 'GET', '/api/subs')).body.find((s) => s.name === 'Bright Electric Inc').bidsWon, 1);

  // The subcontract: its wording, sent to sign online, signed by the sub.
  const w = (await call('alice', 'GET', `/api/subcontracts/${done.subcontracts[0].id}/wording`)).body;
  assert.match(w.body, /SCOPE OF WORK\n- Service & panel: \$42,000\.00/);
  assert.match(w.body, /SUBCONTRACTOR EXCLUSIONS\nFire alarm by others/);
  assert.match(w.body, /complete within 8 weeks/);
  const doc = (await call('alice', 'POST', `/api/subcontracts/${done.subcontracts[0].id}/send`, {})).body;
  assert.equal(doc.kind, 'subcontract');
  assert.equal((await client('POST', `/api/public/sign/${doc.token}`, { name: 'Sam Bright', strokes: STROKES, agree: true })).status, 200);
  const pk = (await call('alice', 'GET', B)).body[0];
  assert.deepEqual([pk.status, pk.subcontracts[0].documentStatus], ['awarded', 'signed']);
  assert.equal((await call('bob', 'POST', `/api/subcontracts/${done.subcontracts[0].id}/changes`, { title: 'X', amountCents: 1 })).status, 404);
});

test('a sub can decline; an awarded trade cannot be changed or removed', async () => {
  const { call, client, job, sub } = await setup();
  const a = await sub('Summit Drywall');
  const pkg = (await call('alice', 'POST', `/api/projects/${job.id}/bid-packages`, { trade: 'Drywall', scope: ['Framing', 'Board'] })).body;
  const inv = (await call('alice', 'POST', `/api/bid-packages/${pkg.id}/invites`, { subIds: [a.id] })).body.invites[0];
  assert.equal((await client('POST', `/api/public/bid/${inv.token}/decline`, {})).status, 200);
  assert.equal((await call('alice', 'GET', `/api/bid-packages/${pkg.id}/level`)).body.notIn[0].declined, true);
  // Inviting again gives a new link; the old one stops working.
  const again = (await call('alice', 'POST', `/api/bid-packages/${pkg.id}/invites`, { subIds: [a.id] })).body.invites[0];
  assert.equal((await client('GET', `/api/public/bid/${inv.token}`)).status, 404);
  await client('POST', `/api/public/bid/${again.token}`, { prices: { k1: 500000, k2: 700000 } });
  await call('alice', 'POST', `/api/bid-packages/${pkg.id}/award`, { inviteId: again.inviteId });
  assert.equal((await call('alice', 'PUT', `/api/bid-packages/${pkg.id}`, { trade: 'Drywall', scope: ['X'] })).status, 409);
  assert.equal((await call('alice', 'DELETE', `/api/bid-packages/${pkg.id}`)).status, 409);
});

test('a PDF quote is read against the scope into a draft bid: priced, excluded, lump sum; under the reader cap', async () => {
  const { quoteFrom, createReader } = await import('../src/services/receipts.js');
  const scope = [{ key: 'k1', name: 'Service & panel' }, { key: 'k2', name: 'Fire alarm' }, { key: 'k3', name: 'Permit' }];
  assert.deepEqual(quoteFrom(scope, { items: [{ key: 'k1', status: 'priced', amount: 42000 }, { key: 'k2', status: 'excluded', amount: 0 }, { key: 'zz', status: 'priced', amount: 5 }], exclusions: ' Fire alarm by others ', schedule_weeks: 8, total: 42000 }),
    { prices: { k1: 4200000, k2: null }, exclusions: 'Fire alarm by others', scheduleWeeks: 8, totalCents: 4200000, lumpSum: false });
  assert.deepEqual(quoteFrom(scope, { items: [{ key: 'k1', status: 'not_listed', amount: 0 }], exclusions: '', schedule_weeks: 0, total: 99000 }).prices, { k1: 9900000 });

  // The reader asks the Messages API with the PDF as a document and the scope keys in the prompt.
  const asked = [];
  const fakeApi = async (url, init) => {
    asked.push(JSON.parse(init.body));
    const read = { items: [{ key: 'k1', status: 'priced', amount: 39800 }, { key: 'k2', status: 'excluded', amount: 0 }, { key: 'k3', status: 'priced', amount: 2400 }], exclusions: 'Low voltage by others', schedule_weeks: 10, total: 42200 };
    return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(read) }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const reader = createReader({ ANTHROPIC_API_KEY: 'test-key' }, fakeApi);
  const PDF = new TextEncoder().encode('%PDF-1.4 quote');
  const draft = await reader.readQuote(PDF, scope);
  assert.deepEqual(draft.prices, { k1: 3980000, k2: null, k3: 240000 });
  assert.equal(asked[0].messages[0].content[0].type, 'document');
  assert.match(asked[0].messages[0].content[1].text, /k2: Fire alarm/);
  assert.equal(asked[0].output_config.format.schema.required.includes('items'), true);

  // Through the app: the quote the sub attached is read; office only; nothing is saved until the office saves.
  const db = await freshDb();
  const { call, app } = testApp(db, { alice: person('alice'), pam: person('pam') }, { reader: { configured: true, read: async () => ({}), readQuote: async (bytes, sc) => ({ ...quoteFrom(sc, { items: [{ key: sc[0].key, status: 'priced', amount: 1000 }], exclusions: '', schedule_weeks: 0, total: 1000 }), costMicros: 1000 }) } });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Job' })).body;
  const s = (await call('alice', 'POST', '/api/subs', { name: 'Volt Pro Electric' })).body;
  const pkg = (await call('alice', 'POST', `/api/projects/${job.id}/bid-packages`, { trade: 'Electrical', scope: ['Service & panel', 'Permit'] })).body;
  const i = (await call('alice', 'POST', `/api/bid-packages/${pkg.id}/invites`, { subIds: [s.id] })).body.invites[0];
  assert.equal((await call('alice', 'POST', `/api/bid-invites/${i.inviteId}/read-quote`, {})).status, 400);
  const pdf64 = Buffer.from('%PDF-1.4 quote').toString('base64');
  await app.request(`/api/public/bid/${i.token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prices: { k1: 1 }, quoteBase64: pdf64, quoteFileName: 'volt.pdf' }) });
  assert.equal((await call('pam', 'POST', `/api/bid-invites/${i.inviteId}/read-quote`, {})).status, 403);
  const got = await call('alice', 'POST', `/api/bid-invites/${i.inviteId}/read-quote`, {});
  assert.deepEqual(got.body.prices, { k1: 100000 });
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/bid-packages`)).body[0].invites[0].totalCents, 1);
});

test('the daily reminder: once, only to subs who have not bid, with a fresh link, two days before the due date', async () => {
  const { runBidReminders } = await import('../src/services/bids.js');
  const { bidInviteEmail } = await import('../src/services/email.js');
  const { db, call, client, job, sub } = await setup();
  const a = await sub('Bright Electric Inc'); const b = await sub('Volt Pro Electric'); const c = await sub('Apex Electrical', { email: '' });
  const soon = new Date(Date.now() + 36 * 3600 * 1000).toISOString();
  const pkg = (await call('alice', 'POST', `/api/projects/${job.id}/bid-packages`, { trade: 'Electrical', scope: ['All'], dueAt: soon })).body;
  const later = (await call('alice', 'POST', `/api/projects/${job.id}/bid-packages`, { trade: 'Plumbing', scope: ['All'], dueAt: new Date(Date.now() + 9 * 86400000).toISOString() })).body;
  const sent = (await call('alice', 'POST', `/api/bid-packages/${pkg.id}/invites`, { subIds: [a.id, b.id, c.id] })).body.invites;
  await call('alice', 'POST', `/api/bid-packages/${later.id}/invites`, { subIds: [a.id] });
  await client('POST', `/api/public/bid/${sent.find((i) => i.subName === 'Volt Pro Electric').token}`, { prices: { k1: 100 } });
  const mails = [];
  const mailer = { send: async (m) => { mails.push(m); return true; } };
  assert.equal(await runBidReminders({ db, mailer, origin: 'https://app.example', emailFor: bidInviteEmail }), 1);
  assert.equal(mails[0].to, 'bright@subs.example');
  assert.match(mails[0].subject, /^Reminder: bid due soon: Electrical/);
  const link = mails[0].text.match(/https:\/\/app\.example\/bid#([A-Za-z0-9_-]{43})/)[1];
  assert.equal((await client('GET', `/api/public/bid/${link}`)).status, 200);
  assert.equal((await client('GET', `/api/public/bid/${sent.find((i) => i.subName === 'Bright Electric Inc').token}`)).status, 404);
  assert.equal(await runBidReminders({ db, mailer, origin: 'https://app.example', emailFor: bidInviteEmail }), 0, 'only once');
});
