// tests/duplicates.test.mjs
// Possible duplicates and voided checks (0066; src/services/ledger.js markDuplicates and the reviews, src/services/
// checks.js void, src/services/accounting.js): which pairs are flagged and which are not; a pair cleared as "not a
// duplicate" stays cleared, also across a sheet re-read; Undo flags it again; only a flagged pair can be cleared; a
// voided check counts nowhere and one the bank cleared is an exception; it is all money, closed to people without it.
// Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { markDuplicates, pairKey, rowKey } from '../src/services/ledger.js';

const row = (over) => ({ flags: [], projectId: 'job-1', amountCents: 240000, date: '2026-05-08', source: 'check', id: 'k1', who: 'Mitesh Mistry', title: 'Mitesh Mistry', ...over });

test('which pairs are flagged as possible duplicates', () => {
  const rows = [
    // A check and a labor line alike: flagged as a pair.
    row({ id: 'k1' }),
    row({ source: 'labor', id: 'l1', date: '2026-05-18' }),
    // Two hotel rooms on one night: same record, left alone.
    row({ source: 'card', id: 'c1', who: 'COMFORT INN', amountCents: 44554, date: '2026-02-28' }),
    row({ source: 'card', id: 'c2', who: 'COMFORT INN', amountCents: 44554, date: '2026-02-28' }),
    // Two crew at the same rate: same record, different people, left alone.
    row({ source: 'labor', id: 'l2', who: 'German Barreras', amountCents: 150000, date: '2026-02-03' }),
    row({ source: 'labor', id: 'l3', who: 'Guemercindo Guzman', amountCents: 150000, date: '2026-02-03' }),
    // Under $50, over 30 days apart, or no job: left alone.
    row({ source: 'books', id: 'b1', amountCents: 4000 }), row({ source: 'cost', id: 'x1', amountCents: 4000 }),
    row({ source: 'books', id: 'b2', amountCents: 9000, date: '2026-01-01' }), row({ source: 'cost', id: 'x2', amountCents: 9000, date: '2026-03-01' }),
    row({ source: 'books', id: 'b3', projectId: null, amountCents: 7000 }), row({ source: 'cost', id: 'x3', projectId: null, amountCents: 7000 }),
  ];
  markDuplicates(rows);
  const flagged = rows.filter((r) => r.flags.includes('duplicate')).map((r) => r.id);
  assert.deepEqual(flagged, ['k1', 'l1']);
  assert.equal(rows[0].twin.pair, rows[1].twin.pair);
  assert.equal(rows[0].twin.source, 'labor');
  // A labor or AMEX row is named by date, person and amount, so a sheet re-read (new ids) keeps the same name.
  assert.equal(rowKey(row({ source: 'labor', id: 'new-id', date: '2026-05-18' })), rowKey(rows[1]));
  // Cleared pairs are not flagged again; three alike make one pair.
  const again = [row({ id: 'k1' }), row({ source: 'labor', id: 'l1', date: '2026-05-18' })];
  markDuplicates(again, new Set([pairKey(again[0], again[1])]));
  assert.equal(again.some((r) => r.flags.includes('duplicate')), false);
  const three = [row({ id: 'a' }), row({ id: 'b', date: '2026-05-09' }), row({ id: 'c', date: '2026-05-20' })];
  markDuplicates(three);
  assert.deepEqual(three.map((r) => r.flags.includes('duplicate')), [true, true, false], 'nearest pair first, the third left alone');
});

test('clearing a pair, undoing it, and voided checks', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Elite Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars - 0004' })).body;
  // The same payee and amount twice within 30 days: flagged.
  const first = (await call('alice', 'POST', '/api/checks', { checkDate: '2026-12-04', checkNumber: '3401', payee: 'G', amountCents: 300000, projectId: job.id })).body;
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-12-06', checkNumber: '3402', payee: 'G', amountCents: 300000, projectId: job.id });
  const out = async () => (await call('alice', 'GET', '/api/reports/money-out')).body.rows;
  let flagged = (await out()).filter((r) => r.flags.includes('duplicate'));
  assert.equal(flagged.length, 2);
  const pair = flagged[0].twin.pair;
  assert.equal(flagged[1].twin.pair, pair);

  // Only money editors clear; only a flagged pair can be cleared.
  assert.equal((await call('pam', 'POST', '/api/money/reviews', { pair, note: 'x' })).status, 403);
  assert.equal((await call('alice', 'POST', '/api/money/reviews', { pair: 'check:made-up|check:also-made-up', note: '' })).body.error, 'pair_not_found');
  const saved = (await call('alice', 'POST', '/api/money/reviews', { pair, note: 'Two separate payments' })).body;
  assert.match(saved.summary, /Check 2026-12-0\d G \$3,000\.00 and Check 2026-12-0\d G \$3,000\.00/);
  assert.equal((await out()).some((r) => r.flags.includes('duplicate')), false, 'cleared pairs stay cleared');
  const list = (await call('alice', 'GET', '/api/money/reviews')).body;
  assert.deepEqual(list.map((v) => [v.note, Boolean(v.reviewedBy), Boolean(v.reviewedOn)]), [['Two separate payments', true, true]]);
  assert.equal((await call('pam', 'GET', '/api/money/reviews')).status, 403, 'money only');
  // Undo: flagged again.
  assert.equal((await call('alice', 'DELETE', `/api/money/reviews/${saved.id}`)).status, 204);
  flagged = (await out()).filter((r) => r.flags.includes('duplicate'));
  assert.equal(flagged.length, 2);

  // Void: the check stays in the register, marked, and counts nowhere; undo makes it count again.
  assert.equal((await call('alice', 'PATCH', `/api/checks/${first.id}`, { voided: 'yes' })).status, 400);
  const voided = (await call('alice', 'PATCH', `/api/checks/${first.id}`, { voided: true })).body;
  assert.equal(voided.voided, true);
  assert.match(voided.voidedOn, /^\d{4}-\d{2}-\d{2}$/);
  const register = (await call('alice', 'GET', '/api/checks')).body;
  assert.equal((register.checks ?? register).find((c) => c.id === first.id).voided, true, 'still in the register');
  assert.equal((await out()).filter((r) => r.source === 'check').length, 1, 'not in money out');
  assert.equal((await out()).some((r) => r.flags.includes('duplicate')), false, 'a void check is no duplicate');
  const onJob = (await call('alice', 'GET', `/api/projects/${job.id}/checks`)).body;
  assert.equal(onJob.find((c) => c.id === first.id).voided, true, "the job's list marks it");
  assert.equal((await call('alice', 'PATCH', `/api/checks/${first.id}`, { voided: false })).body.voided, false);
  assert.equal((await out()).filter((r) => r.source === 'check').length, 2);

  // A voided check the bank cleared anyway is an exception on the Money overview.
  await call('alice', 'PATCH', `/api/checks/${first.id}`, { voided: true });
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Bank of the Sierra', kind: 'bank' })).body;
  await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-12', fileName: 'dec.pdf', rows: [{ date: '2026-12-08', description: 'CHECK', amountCents: -300000, checkNumber: '3401' }] });
  const overview = (await call('alice', 'GET', '/api/money/overview')).body;
  const ex = overview.exceptions.find((e) => e.key === 'voided');
  assert.ok(ex, JSON.stringify(overview.exceptions.map((e) => e.key)));
  assert.deepEqual(ex.rows.map((r) => r.title), ['G']);
  const now = (await call('alice', 'GET', '/api/checks')).body;
  assert.deepEqual((now.checks ?? now).filter((c) => c.outstanding).map((c) => c.checkNumber), ['3402'], 'a void check is never outstanding');
});
