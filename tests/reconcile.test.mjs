// Reconcile (src/services/reconcile.js, 0030): a statement's lines are matched
// to the check register and to QuickBooks only when exactly one candidate
// fits; a person's decision is kept; a statement closes only when every line
// is settled; and it is all money, hidden from people without
// financials.view and from other companies.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withSystem } from '../src/db/tenant.js';
import { autoMatch, namesPayment, checkKey } from '../src/services/reconcile.js';

test('what counts as naming a payment', () => {
  assert.equal(checkKey('002291'), '2291');
  assert.ok(namesPayment({ description: 'HOME DEPOT #6612 BAKERSFIELD', checkNumber: '' }, { payee: 'Home Depot', docNumber: '' }));
  assert.ok(namesPayment({ description: 'CHECK', checkNumber: '2291' }, { payee: 'Sparks Electric', docNumber: '002291' }));
  assert.ok(namesPayment({ description: 'FERGUSON ENT 3391', checkNumber: '' }, { payee: 'Ferguson Enterprises LLC', docNumber: '' }));
  assert.ok(!namesPayment({ description: 'SHELL OIL 5744', checkNumber: '' }, { payee: 'Home Depot', docNumber: '' }));
  // Too short to be evidence.
  assert.ok(!namesPayment({ description: 'ABC SUPPLY', checkNumber: '' }, { payee: 'ABC', docNumber: '' }));
});

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: '2318' })).body;
  const companyId = (await call('alice', 'GET', '/api/me')).body.current.companyId;
  // What the QuickBooks sync would have copied in.
  const book = (id, date, payee, amount, doc = '') => withSystem(db, (sys) => sys.query(
    // The kind is the id's prefix, as the sync makes it ("deposit:12"); anything else is a purchase.
    `INSERT INTO qb_payments (company_id, qb_id, kind, txn_date, payee, amount_cents, doc_number, category) VALUES ($1, $2, $7, $3, $4, $5, $6, 'Materials')`,
    [companyId, id, date, payee, amount, doc, ['billpayment', 'payment', 'deposit'].includes(id.split(':')[0]) ? id.split(':')[0] : 'purchase'],
  ));
  return { db, call, job, companyId, book };
}

test('upload, match, decide, close', async () => {
  const { db, call, job, companyId, book } = await setup();
  await book('purchase:1', '2026-11-19', 'Home Depot', -128437);
  await book('purchase:2', '2026-11-25', 'Sparks Electric', -760000, '2291');
  // Two that fit the same line: no automatic match.
  await book('purchase:3', '2026-11-22', 'Shell Oil', -8841);
  await book('purchase:4', '2026-11-23', 'Shell Oil', -8841);
  // Right amount and payee, but a month away.
  await book('purchase:5', '2026-10-01', 'Ferguson', -64210);
  const check = (await call('alice', 'POST', '/api/checks', { checkDate: '2026-11-25', checkNumber: '2291', payee: 'Sparks Electric', amountCents: 760000, projectId: job.id, category: 'Subcontractors' })).body;
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-11-28', checkNumber: '2294', payee: 'City of Bakersfield', amountCents: 123000 });

  assert.equal((await call('pam', 'GET', '/api/reconcile?month=2026-11')).status, 403);
  assert.equal((await call('alice', 'GET', '/api/reconcile?month=nope')).status, 400);
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Checking 4821', kind: 'bank' })).body;
  assert.equal((await call('alice', 'POST', '/api/reconcile/accounts', { name: 'checking 4821', kind: 'bank' })).status, 409);
  const rows = [
    { date: '2026-11-20', description: 'HOME DEPOT #6612', amountCents: -128437 },
    { date: '2026-11-29', description: 'CHECK', amountCents: -760000, checkNumber: '002291' },
    { date: '2026-11-23', description: 'SHELL OIL 5744', amountCents: -8841 },
    { date: '2026-11-22', description: 'FERGUSON ENT 3391', amountCents: -64210 },
    { date: '2026-11-30', description: 'DEPOSIT', amountCents: 5500000 },
  ];
  const upload = (extra = {}) => call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-11', fileName: 'nov.csv', rows, ...extra });
  // Balances that the lines do not explain: nothing is stored.
  assert.equal((await upload({ openingCents: 1000000, closingCents: 1 })).status, 400);
  const made = await upload({ openingCents: 1000000, closingCents: 1000000 + rows.reduce((sum, r) => sum + r.amountCents, 0) });
  assert.deepEqual([made.status, made.body.lines, made.body.matched], [200, 5, 2]);
  assert.equal((await upload()).status, 409);

  const at = `/api/reconcile/statements/${made.body.id}`;
  let s = (await call('alice', 'GET', at)).body;
  const by = (word) => s.lines.find((l) => l.description.includes(word));
  assert.deepEqual([by('HOME').qbPaymentId, by('HOME').matchedBy, by('HOME').qbCategory], ['purchase:1', 'auto', 'Materials']);
  // The check is in both the register and the books, and the register says which job.
  assert.deepEqual([by('CHECK').checkId, by('CHECK').qbPaymentId, by('CHECK').projectName, by('CHECK').category], [check.id, 'purchase:2', '2318', 'Subcontractors']);
  assert.equal(by('SHELL').qbPaymentId, null);
  assert.deepEqual(by('SHELL').candidates.map((c) => c.id).sort(), ['purchase:3', 'purchase:4']);
  assert.deepEqual([by('FERGUSON').qbPaymentId, by('FERGUSON').candidates.length], [null, 0]);

  let o = (await call('alice', 'GET', '/api/reconcile?month=2026-11')).body;
  assert.deepEqual(o.totals, { lines: 5, matched: 2, open: 3, notInBooks: 0, outstandingCount: 1, outstandingCents: 123000 });
  assert.deepEqual(o.outstanding.map((c) => c.checkNumber), ['2294']);
  // Each statement row carries the account's balance at the end of the statement, and the day of its last line.
  assert.deepEqual([o.statements[0].balanceCents, typeof o.statements[0].lastDay], [1000000 + rows.reduce((sum, r) => sum + r.amountCents, 0), 'string']);
  assert.equal((await call('alice', 'POST', `${at}/close`)).status, 409);

  // A person settles the rest. A payment that does not fit, or is used, is refused.
  assert.equal((await call('pam', 'PUT', `/api/reconcile/lines/${by('SHELL').id}`, { qbPaymentId: 'purchase:3' })).status, 403);
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by('SHELL').id}`, { qbPaymentId: 'purchase:5' })).status, 400);
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by('SHELL').id}`, { qbPaymentId: 'purchase:1' })).status, 400);
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by('SHELL').id}`, { qbPaymentId: 'purchase:3' })).status, 204);
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by('FERGUSON').id}`, { projectId: job.id, category: 'Materials' })).status, 204);
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by('DEPOSIT').id}`, { note: 'Owner transfer' })).status, 204);
  // A person's "not this one" survives the next automatic pass.
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by('HOME').id}`, { qbPaymentId: null, note: 'Personal, repaid' })).status, 204);
  assert.equal(await withSystem(db, (sys) => autoMatch(sys, companyId)), 0);
  s = (await call('alice', 'GET', at)).body;
  assert.deepEqual([by('HOME').qbPaymentId, by('HOME').matchedBy], [null, 'person']);
  o = (await call('alice', 'GET', '/api/reconcile?month=2026-11')).body;
  assert.deepEqual([o.totals.open, o.totals.matched, o.totals.notInBooks], [0, 2, 3]);

  assert.equal((await call('alice', 'POST', `${at}/close`)).status, 204);
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by('SHELL').id}`, { note: 'x' })).status, 409);
  assert.equal((await call('alice', 'DELETE', at)).status, 409);
  assert.equal((await call('alice', 'POST', `${at}/reopen`)).status, 204);

  // Another company sees none of it.
  assert.equal((await call('bob', 'GET', at)).status, 404);
  assert.deepEqual((await call('bob', 'GET', '/api/reconcile?month=2026-11')).body.statements, []);
  assert.equal((await call('bob', 'PUT', `/api/reconcile/lines/${by('SHELL').id}`, { note: 'x' })).status, 404);
  assert.equal((await call('bob', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-12', rows })).status, 400);
  assert.equal((await call('alice', 'DELETE', at)).status, 204);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM recon_lines')).rows[0].n, 0);
});

test('statement lines are explained like the same payee was before; card payments are card payments from the start', async () => {
  const { call } = await setup();
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Checking 4784', kind: 'bank' })).body;
  const june = (await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-06', fileName: 'jun.pdf', rows: [
    { date: '2026-06-16', description: 'ACH PMT AMEX EPAYMENT CCD', amountCents: -2703365 },
    { date: '2026-06-17', description: 'PAYMENT AgWest CCD', amountCents: -612469 },
    { date: '2026-06-20', description: 'DEPOSIT', amountCents: 9000000 },
  ] })).body;
  let lines = (await call('alice', 'GET', `/api/reconcile/statements/${june.id}`)).body.lines;
  const by = (list, words) => list.find((l) => l.description.startsWith(words));
  assert.equal(by(lines, 'ACH PMT AMEX').category, 'Card payment', 'a card payment explains itself');
  assert.equal(by(lines, 'PAYMENT AgWest').category, '', 'an unknown payee waits for a person');
  assert.equal((await call('alice', 'PUT', `/api/reconcile/lines/${by(lines, 'PAYMENT AgWest').id}`, { category: 'Loan payment', note: 'Brimhall (AgWest)' })).status < 300, true);
  const july = (await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-07', fileName: 'jul.pdf', rows: [
    { date: '2026-07-17', description: 'PAYMENT AgWest CCD', amountCents: -612469 },
    { date: '2026-07-18', description: 'ACH PMT AMEX EPAYMENT CCD', amountCents: -1500000 },
    { date: '2026-07-19', description: 'PAYMENT AgWest CCD', amountCents: 612469 },
  ] })).body;
  lines = (await call('alice', 'GET', `/api/reconcile/statements/${july.id}`)).body.lines;
  const out = lines.filter((l) => l.description.startsWith('PAYMENT AgWest'));
  assert.deepEqual(out.map((l) => [Math.sign(l.amountCents), l.category, l.note]), [[-1, 'Loan payment', 'Brimhall (AgWest)'], [1, '', '']], 'same payee, same direction only');
  assert.equal(by(lines, 'ACH PMT AMEX').category, 'Card payment');
});

test('a deposit with no payer printed matches the one payment in the books of that amount that week', async () => {
  const { call, book } = await setup();
  await book('payment:1', '2026-06-14', 'UPS Store 4034', 2700000);
  await book('deposit:1', '2026-06-15', '', 2700000);
  await book('payment:2', '2026-06-01', 'Someone', 480000);
  await book('payment:3', '2026-06-02', 'Someone else', 99000);
  await book('payment:4', '2026-06-03', 'Another', 99000);
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Checking 4784', kind: 'bank' })).body;
  const st = (await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-06', fileName: 'jun.pdf', rows: [
    { date: '2026-06-15', description: 'Business Deposit', amountCents: 2700000 },
    { date: '2026-06-16', description: 'Business Deposit', amountCents: 480000 },
    { date: '2026-06-03', description: 'Business Deposit', amountCents: 99000 },
  ] })).body;
  const lines = (await call('alice', 'GET', `/api/reconcile/statements/${st.id}`)).body.lines;
  const of = (cents) => lines.find((l) => l.amountCents === cents).qbPaymentId;
  assert.equal(of(2700000), 'deposit:1', 'the bank side of the money');
  assert.equal(of(480000), null, 'two weeks apart: not matched');
  assert.equal(of(99000), null, 'two payments fit: a person decides');
});

test('a check the bank paid a day early, and one check entered as two register lines, both clear', async () => {
  // Owner, 2026-12-13: #3160 was paid May 19 but dated May 20 in the sheet; #3166 was $3,500 + $792 in the sheet and the
  // bank paid $4,292 once. A check far in the future, or two lines that do not add up, stay outstanding.
  const { call } = await setup();
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-05-20', checkNumber: '3160', payee: 'Rogelio Ramirez', amountCents: 123357 });
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-05-20', checkNumber: '3166', payee: 'Rogelio Ramirez', amountCents: 350000, category: 'Flooring' });
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-05-20', checkNumber: '3166', payee: 'Rogelio Ramirez', amountCents: 79200, category: 'Labor' });
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-05-30', checkNumber: '3170', payee: 'Late Writer', amountCents: 10000 });
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-05-20', checkNumber: '3171', payee: 'Split Vendor', amountCents: 10000 });
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-05-20', checkNumber: '3171', payee: 'Split Vendor', amountCents: 5000 });
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Checking 4784', kind: 'bank' })).body;
  await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-05', fileName: 'may.pdf', rows: [
    { date: '2026-05-19', description: 'Check 3160', amountCents: -123357, checkNumber: '3160' },
    { date: '2026-05-26', description: 'Check 3166', amountCents: -429200, checkNumber: '3166' },
    { date: '2026-05-20', description: 'Check 3170', amountCents: -10000, checkNumber: '3170' },
    { date: '2026-05-27', description: 'Check 3171', amountCents: -12000, checkNumber: '3171' },
  ] });
  const list = (await call('alice', 'GET', '/api/checks')).body;
  const state = Object.fromEntries((list.checks ?? list).map((c) => [`${c.checkNumber}:${c.amountCents}`, c.cleared]));
  assert.deepEqual(state, { '3160:123357': true, '3166:350000': true, '3166:79200': true, '3170:10000': false, '3171:10000': false, '3171:5000': false });
});

test('a deposit can be split between jobs; the parts must add up; it then counts as explained everywhere', async () => {
  const { call, job } = await setup();
  const other = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8166' })).body;
  const acct = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Checking Acct', kind: 'bank' })).body;
  const st = (await call('alice', 'POST', '/api/reconcile/statements', { accountId: acct.id, month: '2026-10', fileName: 'oct.pdf', rows: [
    { date: '2026-10-02', description: 'Business Deposit', amountCents: 1190000 }] })).body;
  const line = (await call('alice', 'GET', `/api/reconcile/statements/${st.id}`)).body.lines[0];
  const put = (who, body) => call(who, 'PUT', `/api/reconcile/lines/${line.id}`, body);
  assert.equal((await put('alice', { splits: [{ projectId: job.id, amountCents: 1000000 }, { projectId: other.id, amountCents: 100000 }] })).status, 400, 'must add up');
  assert.equal((await put('alice', { splits: [{ projectId: job.id, amountCents: 1190000 }] })).status, 400, 'two or more jobs');
  assert.equal((await put('alice', { splits: [{ projectId: job.id, amountCents: 1290000 }, { projectId: other.id, amountCents: -100000 }] })).status, 400, 'no negative share on a deposit');
  assert.equal((await put('pam', { splits: [{ projectId: job.id, amountCents: 700000 }, { projectId: other.id, amountCents: 490000 }] })).status, 403, 'money people only');
  assert.equal((await put('alice', { splits: [{ projectId: job.id, amountCents: 700000 }, { projectId: other.id, amountCents: 490000 }] })).status, 204);
  let got = (await call('alice', 'GET', `/api/reconcile/statements/${st.id}`)).body.lines[0];
  assert.deepEqual(got.splits.map((p) => [p.jobName, p.cents]), [['2318', 700000], ['UPS 8166', 490000]]);
  const dep = (await call('alice', 'GET', '/api/money/deposits')).body;
  assert.equal(dep.unidentified.count, 0);
  assert.match(dep.rows[0].matched, /2318 \$7,000\.00 \+ UPS 8166 \$4,900\.00/);
  assert.equal((await call('alice', 'GET', '/api/money/overview')).body.tiles.unidentifiedDeposits.count, 0);
  // Back to one job: the split goes, the job stays.
  assert.equal((await put('alice', { projectId: other.id, splits: [] })).status, 204);
  got = (await call('alice', 'GET', `/api/reconcile/statements/${st.id}`)).body.lines[0];
  assert.deepEqual([got.projectId, got.splits.length], [other.id, 0]);
  // Another company cannot see or change it.
  assert.ok((await put('bob', { projectId: null })).status >= 400);
});
