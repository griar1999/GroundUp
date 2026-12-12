// tests/accounting.test.mjs
// The Money section's bookkeeping views (src/services/accounting.js, /api/money/*, the register's bank status): a check
// clears when a statement line is matched to it; outstanding checks start at the bank's first statement; "uncleared
// after 3 weeks" only counts what statements have covered for 21 days; checks missing from QuickBooks, unidentified
// deposits and unexplained withdrawals are listed; the month-end checklist lists what is open for a month; and it is
// all money, hidden from people without financials.view. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withSystem } from '../src/db/tenant.js';

test('overview, deposits, month-end and check status', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Elite Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const companyId = (await call('alice', 'GET', '/api/me')).body.current.companyId;
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8234' })).body;
  const book = (id, date, payee, amount, doc = '') => withSystem(db, (sys) => sys.query(
    `INSERT INTO qb_payments (company_id, qb_id, kind, txn_date, payee, amount_cents, doc_number, category) VALUES ($1, $2, $7, $3, $4, $5, $6, '')`,
    [companyId, id, date, payee, amount, doc, id.split(':')[0] === 'payment' ? 'payment' : 'purchase'],
  ));
  // Before the bank's statements: never outstanding.
  await call('alice', 'POST', '/api/checks', { checkDate: '2025-08-20', checkNumber: '2990', payee: 'Old Vendor', amountCents: 10000 });
  // Cleared in November, and in QuickBooks.
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-11-03', checkNumber: '3330', payee: 'Arturo Delgado', amountCents: 290000, projectId: job.id });
  await book('purchase:1', '2026-11-03', 'Arturo Delgado', -290000, '3330');
  // Written early November, never cleared, not in QuickBooks: stale and missing.
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-11-05', checkNumber: '3331', payee: 'Rogelio Ramirez', amountCents: 150000 });
  // Written after the last statement's cover: outstanding but not yet stale.
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-11-25', checkNumber: '3332', payee: 'Luis Gonzalez', amountCents: 50000 });
  await book('purchase:2', '2026-11-25', 'Luis Gonzalez', -50000, '3332');
  await book('payment:3', '2026-11-10', 'UPS 8234', 2927025);

  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Bank of the Sierra', kind: 'bank' })).body;
  await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2025-09', fileName: 'sep.pdf', rows: [{ date: '2025-09-24', description: 'Business Deposit', amountCents: 2840000 }] });
  await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-11', fileName: 'nov.pdf', rows: [
    { date: '2026-11-06', description: 'CHECK', amountCents: -290000, checkNumber: '3330' },
    { date: '2026-11-10', description: 'TAGVORYAN LLC', amountCents: 2927025 },
    { date: '2026-11-18', description: 'Business Deposit', amountCents: 3000000 },
    { date: '2026-11-20', description: 'Overdraft Fee', amountCents: -3500 },
  ] });

  assert.equal((await call('pam', 'GET', '/api/money/overview')).status, 403, 'money only');
  const o = (await call('alice', 'GET', '/api/money/overview')).body;
  assert.equal(o.bankThrough, '2026-11-30');
  assert.deepEqual(o.tiles.outstanding, { count: 2, cents: 200000 }, 'the two uncleared checks since September 2025');
  assert.deepEqual(o.tiles.notInQuickBooks, { count: 2, cents: 160000 }, 'old and the stale one are not in QuickBooks');
  assert.equal(o.tiles.unidentifiedDeposits.count, 2, 'September and the $30,000 November deposit');
  assert.deepEqual(o.tiles.bankToExplain, { count: 1, cents: 3500 });
  const stale = o.exceptions.find((e) => e.key === 'stale');
  assert.deepEqual(stale.rows.map((r) => r.title), ['Rogelio Ramirez'], 'only the check the statements covered for three weeks');

  const checks = (await call('alice', 'GET', '/api/checks')).body;
  const byNo = Object.fromEntries(checks.map((c) => [c.checkNumber, c]));
  assert.deepEqual([byNo['3330'].cleared, byNo['3330'].clearedOn, byNo['3330'].inQuickBooks], [true, '2026-11-06', true]);
  assert.deepEqual([byNo['3331'].cleared, byNo['3331'].inQuickBooks], [false, false]);

  const d = (await call('alice', 'GET', '/api/money/deposits')).body;
  assert.equal(d.rows.length, 3);
  assert.equal(d.rows[0].open, true, 'unidentified first');
  const matched = d.rows.find((r) => r.description === 'TAGVORYAN LLC');
  assert.match(matched.matched, /QuickBooks payment · UPS 8234/);

  const m = (await call('alice', 'GET', '/api/money/month-end?month=2026-11')).body;
  const count = (k) => m.items.find((i) => i.key === k).count;
  assert.equal(m.done, false);
  assert.equal(m.last, '2026-11-30');
  assert.equal(count('checks30'), 0, 'nothing written before Oct 31 is open');
  assert.equal(count('deposits'), 1);
  assert.equal(count('withdrawals'), 1);
  assert.equal(count('statements'), 1, 'November is not closed');
  assert.equal((await call('alice', 'GET', '/api/money/month-end?month=nope')).status, 400);
});
