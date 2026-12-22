// tests/plaid.test.mjs
// The bank feed (src/services/plaid.js, /api/plaid, db/migrations/0064_plaid.sql) against a fake Plaid: connecting a
// bank ties its account to the company's Reconcile account and keeps the token sealed; a sync adds only months after
// the last uploaded statement, skips pending ones, never adds a transaction twice, follows Plaid's changes and removals
// unless a line was already matched, and only owners may use it. A card's lines take their job or category from the
// card ledger, and stay out of Money's bank deposits and withdrawals. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { createPlaid } from '../src/services/plaid.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');

function fakePlaid() {
  const seen = [];
  const state = { pages: [] };
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    const path = new URL(url).pathname;
    seen.push({ path, body });
    const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path === '/link/token/create') return ok({ link_token: 'link-sandbox-1' });
    if (path === '/item/public_token/exchange') return ok({ access_token: 'access-sandbox-secret', item_id: 'item-1' });
    if (path === '/accounts/get') return ok({ item: { institution_id: 'ins_1' }, accounts: [{ account_id: 'acc-chk', name: 'Checking', mask: '4784', type: 'depository', balances: { current: 15234.56, available: 15000, limit: null, iso_currency_code: 'USD' } }] });
    if (path === '/institutions/get_by_id') return ok({ institution: { name: 'Bank of the Sierra' } });
    if (path === '/transactions/sync') {
      const page = state.pages.shift() ?? { added: [], modified: [], removed: [], next_cursor: body.cursor ?? 'c0', has_more: false };
      // A page given as { error } answers as Plaid does with that error code.
      if (page.error) return new Response(JSON.stringify({ error_code: page.error, error_message: 'Underlying transaction data changed since last page was fetched. Please restart pagination from last update.' }), { status: 400 });
      return ok(page);
    }
    if (path === '/item/remove') return ok({});
    return new Response('{}', { status: 404 });
  };
  return { seen, state, plaid: createPlaid({ PLAID_CLIENT_ID: 'cid', PLAID_SECRET: 'sec', PLAID_ENV: 'production' }, fetchFn), sandboxPlaid: createPlaid({ PLAID_CLIENT_ID: 'cid', PLAID_SECRET: 'sec', PLAID_ENV: 'sandbox' }, fetchFn) };
}

async function setup() {
  const db = await freshDb();
  const fake = fakePlaid();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY });
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') }, { connectors, plaid: fake.plaid });
  await call('alice', 'POST', '/api/signup', { companyName: 'Elite Construction' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'office' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  return { db, call, fake };
}

test('bank feed: connect, sync after the last statement, no doubles, changes and removals, owners only', async () => {
  const { db, call, fake } = await setup();
  // The company's bank account with its uploaded November statement.
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Bank of the Sierra', kind: 'bank' })).body;
  await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-11', fileName: 'nov.pdf', rows: [{ date: '2026-11-20', description: 'HOME DEPOT', amountCents: -12000 }] });

  assert.equal((await call('pam', 'POST', '/api/plaid/link-token', { consent: true })).status, 403, 'office cannot connect the bank');
  assert.equal((await call('alice', 'POST', '/api/plaid/link-token', {})).status, 400, 'no link without consent');
  assert.equal((await call('alice', 'POST', '/api/plaid/link-token', { consent: true })).body.linkToken, 'link-sandbox-1');
  const agreed = (await db.query("SELECT target FROM audit_log WHERE action = 'plaid.consent'")).rows;
  assert.equal(agreed.length, 1, 'the consent is recorded');
  assert.match(agreed[0].target, /authorize Tectura to access and store/);

  fake.state.pages.push({
    added: [
      { transaction_id: 't-nov', account_id: 'acc-chk', amount: 120, date: '2026-11-20', name: 'HOME DEPOT', pending: false },
      { transaction_id: 't-dep', account_id: 'acc-chk', amount: -13275.5, date: '2026-12-02', name: 'Mobile Deposit', pending: false },
      { transaction_id: 't-chk', account_id: 'acc-chk', amount: 2900, date: '2026-12-03', name: 'CHECK 3346', check_number: '3346', pending: false },
      { transaction_id: 't-pend', account_id: 'acc-chk', amount: 50, date: '2026-12-04', name: 'Pending gas', pending: true },
    ],
    modified: [], removed: [], next_cursor: 'c1', has_more: false,
  });
  const made = await call('alice', 'POST', '/api/plaid/items', { publicToken: 'public-sandbox-1234567' });
  assert.equal(made.status, 200);
  assert.equal(made.body.added, 2, 'only December, not the uploaded November, and not the pending one');

  const list = (await call('alice', 'GET', '/api/plaid')).body;
  assert.equal(list.available, true);
  assert.equal(list.items[0].institution, 'Bank of the Sierra');
  assert.deepEqual(list.items[0].accounts.map((a) => [a.name, a.mask, a.reconAccount]), [['Checking', '4784', 'Bank of the Sierra']], 'tied to the existing account');
  assert.equal(JSON.stringify(list).includes('access-sandbox-secret'), false, 'the token never reaches the browser');
  const stored = (await db.query('SELECT token_cipher, sync_cursor FROM plaid_items')).rows[0];
  assert.equal(stored.token_cipher.includes('access-sandbox'), false, 'the token is sealed in the database');
  assert.equal(stored.sync_cursor, 'c1');

  const lines = async () => (await db.query(`SELECT l.description, l.amount_cents::float8 AS a, l.check_number, to_char(s.month, 'YYYY-MM') AS m, s.file_name FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id WHERE l.plaid_txn_id IS NOT NULL ORDER BY l.txn_date`)).rows;
  assert.deepEqual((await lines()).map((l) => [l.description, l.a, l.check_number, l.m, l.file_name]), [
    ['Mobile Deposit', 1327550, '', '2026-12', 'Bank feed'],
    ['CHECK 3346', -290000, '3346', '2026-12', 'Bank feed'],
  ], 'money in is positive, out is negative, under a Bank feed month');

  // A matched line keeps what it was; an unmatched one follows Plaid; a repeat is not added again.
  await db.query("UPDATE recon_lines SET category = 'Owner money' WHERE plaid_txn_id = 't-dep'");
  fake.state.pages.push({
    added: [{ transaction_id: 't-chk', account_id: 'acc-chk', amount: 2900, date: '2026-12-03', name: 'CHECK 3346', pending: false }],
    modified: [{ transaction_id: 't-chk', account_id: 'acc-chk', amount: 2950, date: '2026-12-03', name: 'CHECK 3346 FIX', pending: false }, { transaction_id: 't-dep', account_id: 'acc-chk', amount: -1, date: '2026-12-02', name: 'changed', pending: false }],
    removed: [], next_cursor: 'c2', has_more: false,
  });
  const id = list.items[0].id;
  assert.equal((await call('bob', 'POST', `/api/plaid/items/${id}/sync`)).status, 404, 'another company cannot sync it');
  assert.equal((await call('alice', 'POST', `/api/plaid/items/${id}/sync`)).body.added, 0);
  assert.deepEqual((await lines()).map((l) => [l.description, l.a]), [['Mobile Deposit', 1327550], ['CHECK 3346 FIX', -295000]]);
  fake.state.pages.push({ added: [], modified: [], removed: [{ transaction_id: 't-chk' }, { transaction_id: 't-dep' }], next_cursor: 'c3', has_more: false });
  await call('alice', 'POST', `/api/plaid/items/${id}/sync`);
  assert.deepEqual((await lines()).map((l) => l.description), ['Mobile Deposit'], 'a removed line goes unless someone explained it');

  assert.equal((await call('alice', 'DELETE', `/api/plaid/items/${id}`)).status, 204);
  assert.ok(fake.seen.some((s) => s.path === '/item/remove' && s.body.access_token === 'access-sandbox-secret'), 'Plaid is told to forget the access');
  assert.equal((await call('alice', 'GET', '/api/plaid')).body.items.length, 0);
  assert.equal((await lines()).length, 1, 'lines already in Reconcile stay');
});

test('bank feed: when the bank changes data mid-read, the read starts over and nothing is doubled', async () => {
  const { db, call, fake } = await setup();
  fake.plaid.retryWaitMs = 0;
  const t = (id, day) => ({ transaction_id: id, account_id: 'acc-chk', amount: 10, date: day, name: id, pending: false });
  fake.state.pages.push(
    { added: [t('t1', '2026-12-01')], modified: [], removed: [], next_cursor: 'p1', has_more: true },
    { error: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' },
    { added: [t('t1', '2026-12-01')], modified: [], removed: [], next_cursor: 'p1', has_more: true },
    { added: [t('t2', '2026-12-02')], modified: [], removed: [], next_cursor: 'p2', has_more: false },
  );
  const made = await call('alice', 'POST', '/api/plaid/items', { publicToken: 'public-sandbox-1234567' });
  assert.equal(made.status, 200);
  assert.equal(made.body.added, 2, 'both lines, once each');
  assert.deepEqual(fake.seen.filter((x) => x.path === '/transactions/sync').map((x) => x.body.cursor ?? null), [null, 'p1', null, 'p1'], 'the read started over from the beginning');
  const stored = (await db.query('SELECT sync_cursor, last_error FROM plaid_items')).rows[0];
  assert.deepEqual([stored.sync_cursor, stored.last_error], ['p2', '']);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM recon_lines WHERE plaid_txn_id IS NOT NULL')).rows[0].n, 2);

  // Still changing after five tries: the person is told it is still loading, in plain words.
  for (let i = 0; i < 5; i++) fake.state.pages.push({ error: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' });
  const id = (await call('alice', 'GET', '/api/plaid')).body.items[0].id;
  const failed = await call('alice', 'POST', `/api/plaid/items/${id}/sync`);
  assert.equal(failed.status, 503);
  assert.match((await call('alice', 'GET', '/api/plaid')).body.items[0].lastError, /still sending its history.*Press Sync again/);
  assert.equal((await db.query('SELECT sync_cursor FROM plaid_items')).rows[0].sync_cursor, 'p2', 'the saved place is kept');
});

test('bank feed: not offered without Plaid keys', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') }, { connectors: createConnectors({ CONNECTIONS_KEY: KEY }) });
  await call('alice', 'POST', '/api/signup', { companyName: 'Elite Construction' });
  assert.equal((await call('alice', 'GET', '/api/plaid')).body.available, false);
  assert.equal((await call('alice', 'POST', '/api/plaid/link-token', { consent: true })).status, 503);
});

test('bank feed: a sandbox bank gets its own Sandbox account and is never matched to real books', async () => {
  const db = await freshDb();
  const fake = fakePlaid();
  const { call } = testApp(db, { alice: person('alice') }, { connectors: createConnectors({ CONNECTIONS_KEY: KEY }), plaid: fake.sandboxPlaid });
  await call('alice', 'POST', '/api/signup', { companyName: 'Elite Construction' });
  await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Bank of the Sierra', kind: 'bank' });
  fake.state.pages.push({ added: [{ transaction_id: 't1', account_id: 'acc-chk', amount: 25, date: '2026-12-05', name: 'Uber', pending: false }], modified: [], removed: [], next_cursor: 'c1', has_more: false });
  assert.equal((await call('alice', 'POST', '/api/plaid/items', { publicToken: 'public-sandbox-1234567' })).body.added, 1);
  const accts = (await db.query('SELECT name FROM recon_accounts ORDER BY name')).rows.map((r) => r.name);
  assert.deepEqual(accts, ['Bank of the Sierra', 'Sandbox · Bank of the Sierra ••4784']);
  const where = (await db.query('SELECT r.name FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id JOIN recon_accounts r ON r.id = s.account_id')).rows.map((x) => x.name);
  assert.deepEqual(where, ['Sandbox · Bank of the Sierra ••4784'], 'the real account gets nothing');
});

test('card feed: lines take their job or category from the card ledger, nearest day first, each ledger row once', async () => {
  const { db, call } = await setup();
  const { withSystem } = await import('../src/db/tenant.js');
  const { labelFromCardLedger } = await import('../src/services/reconcile.js');
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 2318' })).body;
  const co = (await db.query('SELECT company_id FROM projects WHERE id = $1', [job.id])).rows[0].company_id;
  const run = (sql, args) => withSystem(db, (sys) => sys.query(sql, args));
  const card = (await run("INSERT INTO recon_accounts (company_id, name, kind) VALUES ($1, 'American Express ••1009', 'card') RETURNING id", [co])).rows[0].id;
  const st = (await run("INSERT INTO recon_statements (company_id, account_id, month, file_name) VALUES ($1, $2, '2026-11-01', 'Bank feed') RETURNING id", [co, card])).rows[0].id;
  const line = (pos, day, words, cents) => run('INSERT INTO recon_lines (company_id, statement_id, position, txn_date, description, amount_cents, check_number, plaid_txn_id) VALUES ($1, $2, $3, $4, $5, $6, \'\', $7)', [co, st, pos, day, words, cents, `t${pos}`]);
  await line(0, '2026-11-03', 'THE HOME DEPOT 1064', -198148);
  await line(1, '2026-11-05', 'SHELL OIL 574', -8600);
  await line(2, '2026-11-06', 'SHELL OIL 574', -8600);
  await line(3, '2026-11-07', 'ONLINE PAYMENT - THANK YOU', 500000);
  await line(4, '2026-11-08', 'SOMETHING NOT IN THE SHEET', -1234);
  await line(5, '2026-11-09', 'HAMPTON INN', -72566);
  await line(6, '2026-11-10', 'Home Depot', -4100);
  await line(7, '2026-11-11', 'Lowe\'s', -2500);
  // Both already tied to a QuickBooks purchase on the first sync: the match stays, and the line still gets its job.
  await run("INSERT INTO qb_payments (company_id, qb_id, kind, txn_date, payee, amount_cents, category, project_id) VALUES ($1, 'purchase:1', 'purchase', '2026-11-10', 'Home Depot', 4100, 'Supplies & Materials', NULL), ($1, 'purchase:2', 'purchase', '2026-11-11', 'Lowe''s', 2500, 'Supplies & Materials', $2)", [co, job.id]);
  await run("UPDATE recon_lines SET qb_payment_id = 'purchase:' || (position - 5), matched_by = 'auto' WHERE position IN (6, 7)");
  const charge = (day, words, category, text, project, cents) => run('INSERT INTO card_charges (company_id, project_id, charge_date, description, category, project_text, has_receipt, amount_cents) VALUES ($1, $2, $3, $4, $5, $6, false, $7)', [co, project, day, words, category, text, cents]);
  await charge('2026-11-01', 'THE HOME DEPOT 1064 BAKERSFIELD CA', 'Material', 'UPS2318', job.id, 198148);
  await charge('2026-11-04', 'SHELL OIL 574', '', 'Fuel', null, 8600);
  await charge('2026-11-06', 'SHELL OIL 574', '', 'Fuel', null, 8600);
  await charge('2026-11-20', 'HAMPTON INN', 'Lodging', 'UPS2318', job.id, 72566);
  await charge('2026-11-10', 'THE HOME DEPOT 6612', 'Material', 'UPS2318', job.id, 4100);
  // A line someone already answered keeps its answer.
  await run("UPDATE recon_lines SET category = 'Mine', matched_by = 'person' WHERE plaid_txn_id = 't2'");
  const labelled = await withSystem(db, (sys) => labelFromCardLedger(sys, co));
  const rows = (await db.query('SELECT plaid_txn_id AS t, project_id AS p, category AS c, qb_payment_id AS q FROM recon_lines ORDER BY position')).rows;
  assert.deepEqual(rows.filter((r) => r.q).map((r) => [r.t, r.p === job.id ? 'job' : r.p, r.c, r.q]), [
    ['t6', 'job', 'Material', 'purchase:1'],
    ['t7', 'job', 'Supplies & Materials', 'purchase:2'],
  ], 'a QuickBooks-matched line keeps its match and takes the ledger job, else the QuickBooks job');
  assert.deepEqual(rows.filter((r) => !r.q).map((r) => [r.t, r.p === job.id ? 'job' : r.p, r.c]), [
    ['t0', 'job', 'Material'],
    ['t1', null, 'Fuel'],
    ['t2', null, 'Mine'],
    ['t3', null, 'Card payment'],
    ['t4', null, ''],
    ['t5', null, ''],
  ], 'job or category from the ledger; a payment is a card payment; no ledger row, or one 11 days off, leaves it open');
  assert.equal(labelled, 5);
  // Card lines are not bank deposits or withdrawals: Money's Deposits list and Needs you tiles leave them out.
  assert.equal((await call('alice', 'GET', '/api/money/deposits')).body.rows.length, 0, 'a card payment is not a deposit');
  const tiles = (await call('alice', 'GET', '/api/money/overview')).body.tiles;
  assert.equal(tiles.bankToExplain.count, 0, 'open card charges are not bank withdrawals');
});

test('Accounts: each account with its balance from the bank and every line, newest first, with search; money people only', async () => {
  const { call, fake } = await setup();
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Bank of the Sierra', kind: 'bank' })).body;
  await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-11', fileName: 'nov.pdf', rows: [{ date: '2026-11-20', description: 'HOME DEPOT', amountCents: -12000 }, { date: '2026-11-25', description: 'CHECK 3301', amountCents: -50000 }] });
  fake.state.pages.push({ added: [{ transaction_id: 't-dep', account_id: 'acc-chk', amount: -13275.5, date: '2026-12-02', name: 'Mobile Deposit', pending: false }], modified: [], removed: [], next_cursor: 'c1', has_more: false });
  await call('alice', 'POST', '/api/plaid/items', { publicToken: 'public-sandbox-1234567' });

  const list = (await call('alice', 'GET', '/api/bank-accounts')).body;
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].name, list[0].lines, list[0].firstDate, list[0].lastDate, list[0].mask], ['Bank of the Sierra', 3, '2026-11-20', '2026-12-02', '4784']);
  assert.deepEqual(list[0].balance, { currentCents: 1523456, availableCents: 1500000, limitCents: null, currency: 'USD' });
  assert.equal(JSON.stringify(list).includes('access-sandbox'), false, 'no token leaves');

  const all = (await call('alice', 'GET', `/api/bank-accounts/${account.id}/lines`)).body;
  assert.deepEqual(all.lines.map((l) => [l.date, l.description, l.amountCents, l.fromFeed]), [['2026-12-02', 'Mobile Deposit', 1327550, true], ['2026-11-25', 'CHECK 3301', -50000, false], ['2026-11-20', 'HOME DEPOT', -12000, false]]);
  assert.equal(all.more, false);
  assert.deepEqual((await call('alice', 'GET', `/api/bank-accounts/${account.id}/lines?q=depot`)).body.lines.map((l) => l.description), ['HOME DEPOT']);
  assert.deepEqual((await call('alice', 'GET', `/api/bank-accounts/${account.id}/lines?q=500`)).body.lines.map((l) => l.description), ['CHECK 3301'], 'by amount');
  const last = all.lines[0];
  assert.deepEqual((await call('alice', 'GET', `/api/bank-accounts/${account.id}/lines?before=${last.date}|${last.id}`)).body.lines.length, 2, 'the next page starts after the last line');

  assert.equal((await call('pam', 'GET', '/api/bank-accounts')).status, 403, 'office without money access');
  assert.deepEqual((await call('bob', 'GET', '/api/bank-accounts')).body, [], 'another company sees none');
  assert.deepEqual((await call('bob', 'GET', `/api/bank-accounts/${account.id}/lines`)).body.lines, []);
});
