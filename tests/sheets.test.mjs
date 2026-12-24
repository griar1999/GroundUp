// The check register read from a company's Google Sheet (src/services/sheets.js):
// columns found by heading, duplicates caught against what Metivo holds, the
// Project cell tied to a job by its number, only a Google Sheets link is
// accepted, only owner/office may run it, and one company never gets another's.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { importAll, readRegister, sheetLink } from '../src/services/sheets.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const LINK = 'https://docs.google.com/spreadsheets/d/1-xCXvub8V7pgeuItiv6tv0iQfQronHlNgYFcfh5Wxxx/edit?gid=15#gid=15';
const HEAD = ['Timestamp', 'Check #', 'Amount:', 'Category', 'Payable:', 'Description:', 'Invoice #', 'Project'];

async function setup() {
  const book = { rows: [HEAD, ['1/7/2026', '3001', '$3,560.00', 'Design', 'Nor-Cal Fire Protection', '', '114316', 'UPS8157'], ['1/14/2026', '3002', '$5,000.00', 'Payroll Expense', 'G Riar', "G's Pay"], ['1/14/2026', '', '$250.00', 'Labor', 'Cash', 'Helper'], ['1/14/2026', '', '$250.00', 'Labor', 'Cash', 'Helper'], ['', '', '', '', 'Total', '']], asked: [] };
  const fakeGoogle = async (url) => {
    const u = String(url);
    book.asked.push(u);
    if (u.includes('/values/')) return new Response(JSON.stringify({ values: book.rows }), { status: 200 });
    if (u.includes('sheets.googleapis.com')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 0, title: 'Labor Ledger' } }, { properties: { sheetId: 15, title: "Check's" } }] }), { status: 200 });
    if (u.includes('userinfo')) return new Response(JSON.stringify({ email: 'office@example.com' }), { status: 200 });
    return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r' }), { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, fakeGoogle);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const pm = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: pm.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8157' })).body;
  const connect = async (user) => {
    const url = new URL((await call(user, 'POST', '/api/connections/gdrive/connect')).body.url);
    await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': user } });
    return url;
  };
  return { db, connectors, call, connect, job, book };
}

test('only a Google Sheets link is a sheet', () => {
  assert.deepEqual(sheetLink(LINK), { id: '1-xCXvub8V7pgeuItiv6tv0iQfQronHlNgYFcfh5Wxxx', gid: 15 });
  assert.equal(sheetLink('https://evil.example/spreadsheets/d/1-xCXvub8V7pgeuItiv6tv0iQfQronHlNgYFcfh5Wxxx'), null);
  assert.equal(sheetLink('https://docs.google.com/spreadsheets/d/../../drive/v3/files'), null);
});

test('the register is read by its headings; rows without a date, payee or amount are skipped', () => {
  const { checks, skipped } = readRegister([['Elite'], HEAD, ['12/15/2025', '3000', '$2,600.00', 'Rent', 'Cardinal Capital Management', 'Rent'], ['bad', '1', '$5.00', '', 'X'], ['2026-01-02', '', '(1,000.50)', '', 'Y']]);
  assert.equal(skipped, 1);
  assert.deepEqual(checks.map((c) => [c.date, c.number, c.cents, c.payee]), [['2025-12-15', '3000', 260000, 'Cardinal Capital Management'], ['2026-01-02', '', 100050, 'Y']]);
});

test('checks come in once, tied to the job by number, and duplicates are caught', async () => {
  const { db, connectors, call, connect, job, book } = await setup();
  const url = await connect('alice');
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.match(url.searchParams.get('scope'), /spreadsheets\.readonly/);
  assert.equal((await call('alice', 'POST', '/api/sheets/sync')).status, 409, 'no sheet named yet');
  assert.equal((await call('alice', 'PUT', '/api/connections/gdrive', { checkSheet: 'https://example.com/sheet', copyJobFiles: false })).status, 400);
  await call('alice', 'PUT', '/api/connections/gdrive', { checkSheet: LINK, copyJobFiles: false });
  // One of the sheet's checks was already typed into Metivo by hand.
  await call('alice', 'POST', '/api/checks', { checkDate: '2026-01-15', checkNumber: '3002', payee: 'Gurpinder Riar', amountCents: 500000 });
  assert.equal((await call('pam', 'POST', '/api/sheets/sync')).status, 403);
  assert.deepEqual((await call('alice', 'POST', '/api/sheets/sync')).body, { added: 3, duplicates: 1, renumbered: 0, skipped: 1, linked: 0, cardCharges: null, laborLines: null });
  assert.ok(book.asked.some((u) => u.includes(encodeURIComponent("'Check''s'"))), 'reads the tab the link points at');
  const checks = (await call('alice', 'GET', '/api/checks')).body;
  const list = checks.checks ?? checks;
  assert.equal(list.length, 4);
  const fire = list.find((c) => c.checkNumber === '3001');
  assert.deepEqual([fire.checkDate, fire.amountCents, fire.payee, fire.category, fire.invoice, fire.projectId], ['2026-01-07', 356000, 'Nor-Cal Fire Protection', 'Design', '114316', job.id]);
  assert.equal(list.filter((c) => c.payee === 'Cash').length, 2, 'two like rows in the sheet are two checks');
  // Reading again adds nothing; a new row in the sheet adds one.
  assert.deepEqual((await call('alice', 'POST', '/api/sheets/sync')).body, { added: 0, duplicates: 4, renumbered: 0, skipped: 1, linked: 0, cardCharges: null, laborLines: null });
  book.rows.push(['1/20/2026', '3010', '$75.25', 'Material', 'Home Depot', '', '', 'UPS9999']);
  assert.equal(await importAll({ db, connectors }), 1);
  const after = (await call('alice', 'GET', '/api/checks')).body;
  assert.equal((after.checks ?? after).find((c) => c.checkNumber === '3010').projectId, null, 'no such job: comes in unassigned');
  // The job arrives later (say, from Monday.com): the next read ties the waiting check to it.
  const late = (await call('alice', 'POST', '/api/projects', { name: 'UPS 9999' })).body;
  assert.deepEqual((await call('alice', 'POST', '/api/sheets/sync')).body, { added: 0, duplicates: 5, renumbered: 0, skipped: 1, linked: 1, cardCharges: null, laborLines: null });
  const tied = (await call('alice', 'GET', '/api/checks')).body;
  assert.equal((tied.checks ?? tied).find((c) => c.checkNumber === '3010').projectId, late.id);
  assert.ok((await call('alice', 'GET', '/api/sheets')).body.syncedAt);
  // The sheet renumbers a check (owner, 2026-12-13: nine checks moved up by 7 and each came in twice) and gives its old
  // number to a new check: the held check takes its new number, keeps its job, and only the new one is added.
  const row = book.rows.find((r) => r[1] === '3010');
  row[1] = '3017';
  book.rows.push(['1/21/2026', '3010', '$40.00', 'Material', 'Lowes', '', '', '']);
  assert.deepEqual((await call('alice', 'POST', '/api/sheets/sync')).body, { added: 1, duplicates: 4, renumbered: 1, skipped: 1, linked: 0, cardCharges: null, laborLines: null });
  const moved = ((await call('alice', 'GET', '/api/checks')).body);
  const all = moved.checks ?? moved;
  assert.deepEqual(all.filter((c) => c.payee === 'Home Depot').map((c) => [c.checkNumber, c.projectId]), [['3017', late.id]]);
  assert.equal(all.find((c) => c.checkNumber === '3010').payee, 'Lowes');
  assert.equal(all.length, 6);
  // The other company has nothing of it.
  const theirs = (await call('bob', 'GET', '/api/checks')).body;
  assert.equal((theirs.checks ?? theirs).length, 0);
  assert.equal((await call('bob', 'POST', '/api/sheets/sync')).status, 409);
});

test('two jobs at the same store: a row goes to the one whose start date is nearest its own date', async () => {
  const { call, connect, book } = await setup();
  await connect('alice');
  await call('alice', 'PUT', '/api/connections/gdrive', { checkSheet: LINK, copyJobFiles: false });
  const first = (await call('alice', 'POST', '/api/projects', { name: 'UPS 7777' })).body;
  const again = (await call('alice', 'POST', '/api/projects', { name: 'UPS 7777' })).body;
  await call('alice', 'PATCH', `/api/projects/${first.id}`, { startDate: '2026-07-20' });
  await call('alice', 'PATCH', `/api/projects/${again.id}`, { startDate: '2027-01-07' });
  book.rows.push(['2/19/2026', '4001', '$10.00', 'Material', 'Home Depot', '', '', 'UPS7777'], ['12/30/2026', '4002', '$20.00', 'Material', 'Lowes', '', '', 'UPS7777']);
  await call('alice', 'POST', '/api/sheets/sync');
  const got = (await call('alice', 'GET', '/api/checks')).body;
  const list = got.checks ?? got;
  assert.equal(list.find((c) => c.checkNumber === '4001').projectId, first.id, 'February: the July job');
  assert.equal(list.find((c) => c.checkNumber === '4002').projectId, again.id, 'late December: the January job');
});
