// Money out (src/services/ledger.js) and the two ledger tabs of the company's
// spreadsheet (readCards / readLabor in src/services/sheets.js): the tabs are
// read by their headings, card payments are not spending, each payment is
// counted once across the labor ledger, the register and QuickBooks, and only
// people who may see money receive any of it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { readCards, readLabor } from '../src/services/sheets.js';
import { countOnce, merchantOf, tidyCategory } from '../src/services/ledger.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const LINK = 'https://docs.google.com/spreadsheets/d/1-xCXvub8V7pgeuItiv6tv0iQfQronHlNgYFcfh5Wxxx/edit?gid=15#gid=15';
const CHECKS = [['Timestamp', 'Check #', 'Amount:', 'Category', 'Payable:', 'Description:', 'Invoice #', 'Project'], ['1/14/2026', '3001', '$3,480.00', 'Labor', 'Sam Worker', '', '', 'UPS8157'], ['1/15/2026', '3002', '$900.00', 'Rent', 'Landlord LLC', '', '', '']];
const CARDS = [['DATE', 'Description', '', 'Project #', 'Matched', 'Amount'], ['2026-01-07', 'THE HOME DEPOT #0653SANTA CLARITA CA', 'Material', 'UPS8157', 'N', '$3,274.50'], ['2026-01-09', 'ONLINE PAYMENT - THANK YOU', '', 'Payment', 'N', '($8,252.71)'], ['2026-01-13', 'Hilton Statement Credit', 'Lodging', 'UPS8157', 'Y', '($50.00)'], ['2025-12-16', 'DROPBOX*KXS3VW316R5XSAN FRANCISCO CA', '', 'Subscription', 'Subscription', '$119.88'], ['2026-01-08', 'SHELL OIL', '', '', 'N', '$86.00'], ['bad', 'X', '', '', '', '$1.00']];
const LABOR = [['Date', 'Pay Date', 'Name', 'Pay Rate', 'Days', 'Total', 'Paid Amount', 'Work hours/8.5', 'Location', 'Category'], ['1/12/2026', '1/14/2026', 'Sam Worker', '$400.00', '8.2', '$3,280.00', '$3,280.00', '69.70', 'UPS8157', 'Labor'], ['1/12/2026', '1/14/2026', 'Sam Worker', '$400.00', '0.5', '$200.00', '$200.00', '4.25', 'UPS8157', 'Labor'], ['1/13/2026', '1/20/2026', 'Flo Layer', '$3,600.00', '', '', '$3,600.00', '0.00', 'UPS9999', 'Flooring']];

test('the card ledger is read by its headings; payments to the card are left out and credits are negative', () => {
  const { charges, skipped } = readCards(CARDS);
  assert.equal(skipped, 1);
  assert.deepEqual(charges.map((c) => [c.date, c.category, c.project, c.cents, c.hasReceipt]), [['2026-01-07', 'Material', 'UPS8157', 327450, false], ['2026-01-13', 'Lodging', 'UPS8157', -5000, true], ['2025-12-16', '', 'Subscription', 11988, false], ['2026-01-08', '', '', 8600, false]]);
  assert.equal(readCards(CHECKS), null, 'a check register is not a card ledger');
  assert.equal(readCards(LABOR), null);
});

test('the labor ledger is read by its headings', () => {
  const { lines } = readLabor(LABOR);
  assert.deepEqual(lines.map((l) => [l.date, l.payDate, l.person, l.rateCents, l.days, l.cents, l.location]), [['2026-01-12', '2026-01-14', 'Sam Worker', 40000, 8.2, 328000, 'UPS8157'], ['2026-01-12', '2026-01-14', 'Sam Worker', 40000, 0.5, 20000, 'UPS8157'], ['2026-01-13', '2026-01-20', 'Flo Layer', 360000, null, 360000, 'UPS9999']]);
  assert.equal(readLabor(CARDS), null);
});

test('merchants and categories are brought to one spelling', () => {
  assert.equal(merchantOf('THE HOME DEPOT #0653SANTA CLARITA CA'), 'HOME DEPOT');
  assert.equal(merchantOf('THE HOME DEPOT 1064 BAKERSFIELD CA'), 'HOME DEPOT');
  assert.equal(merchantOf('(PC) 0351 CED 084870BAKERSFIELD CA'), 'CED');
  assert.equal(merchantOf('CHEVRON 0098574/CHEVCANYON COUNTRY CA'), 'CHEVRON');
  assert.equal(tidyCategory(' material '), 'Materials');
  assert.equal(tidyCategory('Admin Pay'), 'Admin Pay');
});

test('each payment is counted once: the labor ledger stands for labor checks, the sheet for its QuickBooks line', () => {
  const J = 'job-1';
  const { rows, books } = countOnce({
    labor: [
      { id: 'l1', date: '2026-01-12', payDate: '2026-01-14', person: 'Sam Worker', rateCents: 40000, days: 8.2, amountCents: 328000, projectId: J, category: 'Labor' },
      { id: 'l2', date: '2026-01-12', payDate: '2026-01-14', person: 'Sam Worker', rateCents: 40000, days: 0.5, amountCents: 20000, projectId: J, category: 'Labor' },
      { id: 'l3', date: '2026-01-13', payDate: '2026-01-20', person: 'Flo Layer', rateCents: 360000, days: null, amountCents: 360000, projectId: null, category: 'Flooring' },
    ],
    cards: [
      { id: 'c1', date: '2026-01-07', description: 'THE HOME DEPOT #0653', category: 'Material', projectText: 'UPS8157', hasReceipt: false, amountCents: 327450, projectId: J },
      { id: 'c2', date: '2025-12-16', description: 'DROPBOX*KX', category: '', projectText: 'Subscription', hasReceipt: false, amountCents: 11988, projectId: null },
      { id: 'c3', date: '2026-01-08', description: 'SHELL OIL', category: '', projectText: '', hasReceipt: true, amountCents: 8600, projectId: null },
    ],
    checks: [
      { id: 'k1', date: '2026-01-14', checkNumber: '3001', payee: 'Sam Worker', category: 'Labor', amountCents: 348000, projectId: J },
      { id: 'k2', date: '2026-01-15', checkNumber: '3002', payee: 'Landlord LLC', category: 'Rent', amountCents: 90000, projectId: null },
    ],
    costs: [{ id: 'x1', date: '2026-01-16', title: 'Plane tickets', paidBy: 'G', amountCents: 66000, projectId: J }],
    books: [
      { id: 'b1', date: '2026-01-15', kind: 'check', vendor: 'Sam Worker', category: 'Labor', amountCents: 348000, projectId: J },
      { id: 'b2', date: '2026-01-08', kind: 'card', vendor: 'Home Depot', category: 'Job Materials', amountCents: 327450, projectId: J },
      { id: 'b3', date: '2026-01-20', kind: 'bill', vendor: 'Sparks Electric', category: 'Subcontractors', amountCents: 500000, projectId: J },
      // A QuickBooks labor check with no twin in the register (split across jobs there), and one from before the ledger began.
      { id: 'b4', date: '2026-01-21', kind: 'check', vendor: 'Crew Lead', category: 'Labor:Framing/Drywall', amountCents: 123400, projectId: J },
      { id: 'b5', date: '2025-12-20', kind: 'check', vendor: 'Crew Lead', category: 'Labor', amountCents: 70000, projectId: J },
    ],
  });
  assert.equal(books, true);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  // Counted: three labor lines, three charges, the rent check, the typed cost, the QuickBooks bill and the labor check from before the ledger.
  // Not counted again: labor check 3001, the QuickBooks twins and the QuickBooks labor check.
  assert.deepEqual(rows.map((r) => r.id).sort(), ['b3', 'b5', 'c1', 'c2', 'c3', 'k2', 'l1', 'l2', 'l3', 'x1']);
  assert.equal(rows.reduce((s, r) => s + r.amountCents, 0), 328000 + 20000 + 360000 + 327450 + 11988 + 8600 + 90000 + 66000 + 500000 + 70000);
  assert.match(by.l1.detail, /8\.2 days · \$400 a day/);
  assert.equal(by.l1.inBooks, null, 'labor lines are not compared with QuickBooks one by one');
  assert.deepEqual(by.l3.flags, ['nojob']);
  assert.equal(by.c1.inBooks, true);
  assert.deepEqual(by.c1.flags, ['noreceipt']);
  assert.equal(by.c1.category, 'Materials');
  assert.deepEqual([by.c2.category, by.c2.flags], ['Subscriptions', ['noreceipt']], 'a bucket is overhead on purpose and names the category');
  assert.deepEqual(by.c3.flags, ['nojob', 'nocategory']);
  // Rent is a company running cost (company-expense.js): no job on purpose, so no flag.
  assert.deepEqual([by.k2.inBooks, by.k2.flags], [false, []]);
  assert.equal(by.b3.detail, 'QuickBooks only');
  // Without anything in QuickBooks there is nothing to compare with.
  assert.equal(countOnce({ labor: [], cards: [], checks: [{ id: 'k', date: '2026-01-15', checkNumber: '', payee: 'P', category: 'Rent', amountCents: 1, projectId: null }], costs: [], books: [] }).rows[0].inBooks, null);
});

test('a QuickBooks bill and the check or card that paid it count once; a check paying a labor line counts once', () => {
  // As on UPS 8157 (owner, 2026-12-13): bills entered in QuickBooks, then paid from the register or the card.
  const J = 'job-8157';
  const { rows } = countOnce({
    labor: [{ id: 'l1', date: '2026-04-27', person: 'Mistesh Mistry', rateCents: 0, days: 0, amountCents: 240000, projectId: J, category: 'Admin Pay' }],
    cards: [{ id: 'c1', date: '2026-01-29', description: 'PACE SUPPLY CORP RHONERT PARK CA', category: 'Materials', projectText: 'UPS8157', hasReceipt: true, amountCents: 294691, projectId: J }],
    checks: [
      { id: 'k1', date: '2026-04-10', checkNumber: '3106', payee: 'California Air Systems Inc', category: 'Equipment Expense', amountCents: 4500000, projectId: J },
      // One check pays a bill entered as two lines.
      { id: 'k2', date: '2026-04-16', checkNumber: '3117', payee: 'Nor-Cal Fire Protection', category: 'Fire System', amountCents: 986982, projectId: J },
      // Filed as payroll, but it pays the labor line above.
      { id: 'k3', date: '2026-04-28', checkNumber: '3137', payee: 'Mitesh Mistry', category: 'Payroll Expense', amountCents: 240000, projectId: J },
      // Same amount as a bill but on another job, to another vendor: not the same payment.
      { id: 'k4', date: '2026-03-20', checkNumber: '3200', payee: 'Other Vendor', category: 'Materials', amountCents: 862000, projectId: 'job-other' },
    ],
    costs: [],
    books: [
      { id: 'bill:439:1', date: '2026-03-19', kind: 'bill', vendor: 'California Air Systems Inc', category: 'Equipment Expense', amountCents: 4500000, projectId: J },
      { id: 'bill:616:1', date: '2026-04-06', kind: 'bill', vendor: 'Nor-Cal Fire Protection Inc', category: 'Fire System', amountCents: 247721, projectId: J },
      { id: 'bill:616:2', date: '2026-04-06', kind: 'bill', vendor: 'Nor-Cal Fire Protection Inc', category: 'Fire System', amountCents: 739261, projectId: J },
      { id: 'bill:122:1', date: '2026-01-28', kind: 'bill', vendor: 'PACE Supply Corp', category: 'Supplies & Materials', amountCents: 294691, projectId: J },
      { id: 'bill:641:1', date: '2026-03-18', kind: 'bill', vendor: 'JDS Acoustics', category: 'Materials', amountCents: 862000, projectId: J },
      // A bill paid long after the window stays counted on its own.
      { id: 'bill:700:1', date: '2025-10-01', kind: 'bill', vendor: 'California Air Systems Inc', category: 'Equipment Expense', amountCents: 4500000, projectId: J },
    ],
  });
  const ids = rows.map((r) => r.id).sort();
  assert.deepEqual(ids, ['bill:641:1', 'bill:700:1', 'c1', 'k1', 'k2', 'k4', 'l1']);
  // Travel on a QuickBooks paycheck that is a part-day line on the labor sheet counts once; another person's does not pair.
  const travel = countOnce({
    labor: [{ id: 't1', date: '2026-10-26', person: 'Jose Pacheco', rateCents: 25000, days: 0.5, amountCents: 12500, projectId: J, category: 'Labor' }],
    cards: [], checks: [], costs: [],
    books: [
      { id: 'check:1526:2', date: '2026-11-06', kind: 'check', vendor: 'Jose Pacheco', category: 'Travel', amountCents: 12500, projectId: J },
      { id: 'check:1531:2', date: '2026-11-06', kind: 'check', vendor: 'Luis Gonzalez', category: 'Travel', amountCents: 12500, projectId: J },
    ],
  }).rows.map((r) => r.id).sort();
  assert.deepEqual(travel, ['check:1531:2', 't1']);
  // Crew checks filed as Payroll Expense (UPS 1450) are the labor sheet's pay; the owner's payroll check is not on the sheet and counts.
  const payroll = countOnce({
    labor: [{ id: 'p1', date: '2026-07-20', person: 'Luis Gonzalez', rateCents: 24000, days: 10, amountCents: 240000, projectId: J, category: 'Labor' }],
    cards: [], costs: [],
    checks: [
      { id: 'k3224', date: '2026-07-30', checkNumber: '3224', payee: 'Luis Gonzalez', category: 'Payroll Expense', amountCents: 289830, projectId: J },
      { id: 'kown', date: '2026-07-30', checkNumber: '3300', payee: 'Gurpinder Riar', category: 'Payroll Expense', amountCents: 500000, projectId: null },
    ],
    books: [{ id: 'check:900:1', date: '2026-07-31', kind: 'check', vendor: 'Luis Gonzalez', category: 'Salaries & Wages', amountCents: 289830, projectId: J }],
  }).rows.map((r) => r.id).sort();
  assert.deepEqual(payroll, ['kown', 'p1']);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by.k1.inBooks, true, 'the check is marked as in QuickBooks');
  assert.equal(by.c1.inBooks, true);
});

test('the tabs come in with the checks, replace themselves on the next read, and only money people see them', async () => {
  const book = { cards: CARDS, labor: LABOR };
  const fakeGoogle = async (url) => {
    const u = decodeURIComponent(String(url));
    if (u.includes('/values/')) return new Response(JSON.stringify({ values: /AMEX/.test(u) ? book.cards : /Labor/.test(u) ? book.labor : CHECKS }), { status: 200 });
    if (u.includes('sheets.googleapis.com')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 15, title: 'Checks' } }, { properties: { sheetId: 1, title: 'Labor Ledger' } }, { properties: { sheetId: 2, title: 'AMEX Ledger' } }, { properties: { sheetId: 3, title: 'Sheet7' } }] }), { status: 200 });
    if (u.includes('userinfo')) return new Response(JSON.stringify({ email: 'office@example.com' }), { status: 200 });
    return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r' }), { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, fakeGoogle);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), cory: person('cory') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const crew = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'cory@example.com', role: 'crew' })).body;
  await call('cory', 'POST', '/api/invitations/accept', { token: crew.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8157' })).body;
  const url = new URL((await call('alice', 'POST', '/api/connections/gdrive/connect')).body.url);
  await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': 'alice' } });
  assert.equal((await call('alice', 'PUT', '/api/connections/gdrive', { checkSheet: LINK, copyJobFiles: false })).status, 204);

  const first = (await call('alice', 'POST', '/api/sheets/sync')).body;
  assert.deepEqual([first.added, first.cardCharges, first.laborLines], [2, 4, 3]);
  let out = (await call('alice', 'GET', '/api/reports/money-out')).body;
  assert.equal(out.books, false);
  // Check 3001 is a labor check: the ledger's lines stand for it.
  assert.deepEqual(out.rows.map((r) => r.source).sort(), ['card', 'card', 'card', 'card', 'check', 'labor', 'labor', 'labor']);
  assert.equal(out.rows.find((r) => r.source === 'labor' && r.amountCents === 328000).projectId, job.id);
  const flo = out.rows.find((r) => r.title === 'Flo Layer');
  assert.deepEqual([flo.projectId, flo.jobText, flo.flags], [null, 'UPS9999', ['nojob']], 'a job Metivo does not know stays without a job and keeps the name the sheet gives it');

  // The sheet is the truth: a corrected tab replaces what was read before; the checks are not doubled.
  book.cards = CARDS.slice(0, 2);
  const again = (await call('alice', 'POST', '/api/sheets/sync')).body;
  assert.deepEqual([again.added, again.cardCharges, again.laborLines], [0, 1, 3]);
  out = (await call('alice', 'GET', '/api/reports/money-out')).body;
  assert.equal(out.rows.filter((r) => r.source === 'card').length, 1);

  assert.equal((await call('cory', 'GET', '/api/reports/money-out')).status, 403, 'crew never see money');
  assert.deepEqual((await call('bob', 'GET', '/api/reports/money-out')).body.rows, [], 'another company sees none of it');
  // Row-level security says the same without the route: the app role cannot write these copies.
  await assert.rejects(db.query(`SET ROLE groundup_app; INSERT INTO labor_lines (company_id, work_date, person, paid_cents) SELECT id, '2026-01-01', 'X', 1 FROM companies LIMIT 1`));
});
