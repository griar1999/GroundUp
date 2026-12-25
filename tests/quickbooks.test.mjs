// QuickBooks, read-only (src/services/quickbooks.js, 0029): jobs are matched
// to QuickBooks projects by number, invoices and tagged cost lines are copied
// in, the job board's "paid" follows, money stays hidden from people without
// financials.view, and one company never sees another's rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { matchCustomer, syncAll } from '../src/services/quickbooks.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const BOOKS = {
  Customer: [{ Id: '11', FullyQualifiedName: 'UPS Store:UPS 2318' }, { Id: '12', FullyQualifiedName: 'UPS Store:UPS 2179' }, { Id: '13', FullyQualifiedName: 'UPS Store' }],
  Invoice: [
    { Id: '501', DocNumber: '1042', CustomerRef: { value: '11' }, TxnDate: '2026-11-18', DueDate: '2026-12-03', TotalAmt: 55000, Balance: 0, PrivateNote: 'Deposit' },
    { Id: '502', DocNumber: '1050', CustomerRef: { value: '11' }, TxnDate: '2026-12-02', DueDate: '2026-12-17', TotalAmt: 27500.5, Balance: 27500.5 },
    { Id: '503', DocNumber: '1051', CustomerRef: { value: '12' }, TxnDate: '2026-12-02', TotalAmt: 100, Balance: 100 },
  ],
  Bill: [{ Id: '70', VendorRef: { name: 'Home Depot' }, TxnDate: '2026-11-20', Line: [
    { Id: '1', Amount: 900.1, AccountBasedExpenseLineDetail: { CustomerRef: { value: '11' }, AccountRef: { name: 'Materials' } } },
    { Id: '2', Amount: 50, AccountBasedExpenseLineDetail: { AccountRef: { name: 'Office' } } },
  ] }],
  Account: [
    { Id: '1', Name: 'Framing/Drywall', FullyQualifiedName: 'Labor:Framing/Drywall', AccountType: 'Cost of Goods Sold' },
    { Id: '2', Name: 'Permits', FullyQualifiedName: 'Permits', AccountType: 'Expense' },
    { Id: '3', Name: 'Checking', FullyQualifiedName: 'Checking', AccountType: 'Bank' },
  ],
  Purchase: [
    { Id: '80', PaymentType: 'Check', EntityRef: { name: 'Sparks Electric' }, TxnDate: '2026-11-25', Line: [{ Id: '1', Amount: 7600, AccountBasedExpenseLineDetail: { CustomerRef: { value: '11' }, AccountRef: { name: 'Subcontractors' } } }] },
    { Id: '81', PaymentType: 'CreditCard', Credit: true, TxnDate: '2026-11-26', Line: [{ Id: '1', Amount: 100.1, ItemBasedExpenseLineDetail: { CustomerRef: { value: '11' }, ItemRef: { name: 'Materials' } } }] },
  ],
};

async function setup() {
  const asked = [];
  const fakeIntuit = async (url) => {
    const u = String(url);
    if (u.includes('tokens/bearer')) return new Response(JSON.stringify({ access_token: 'a2', refresh_token: 'r2' }), { status: 200 });
    if (u.includes('/companyinfo/')) return new Response(JSON.stringify({ CompanyInfo: { CompanyName: 'Tectura, Inc' } }), { status: 200 });
    if (u.includes('/query?')) {
      const sql = new URL(u).searchParams.get('query');
      asked.push(sql);
      const entity = sql.match(/from (\w+)/)[1];
      const ids = sql.match(/CustomerRef in \(([^)]*)\)/)?.[1];
      const rows = (BOOKS[entity] ?? []).filter((r) => !ids || ids.includes(`'${r.CustomerRef.value}'`));
      return new Response(JSON.stringify({ QueryResponse: { [entity]: rows } }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, QUICKBOOKS_CLIENT_ID: 'id', QUICKBOOKS_CLIENT_SECRET: 'secret' }, fakeIntuit);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const state = new URL((await call('alice', 'POST', '/api/connections/quickbooks/connect')).body.url).searchParams.get('state');
  await app.request(`/api/connections/callback?state=${state}&code=good&realmId=999`, { headers: { 'x-test-user': 'alice' }, redirect: 'manual' });
  await call('alice', 'PUT', '/api/connections/quickbooks', { invoices: true, payments: true, costs: true });
  const job = async (name) => (await call('alice', 'POST', '/api/projects', { name })).body;
  return { db, call, connectors, asked, a: await job('2318'), b: await job('Riar residence'), c: await job('UPS 2179 Fresno') };
}

test('a job is matched to the one QuickBooks project carrying its number', () => {
  const customers = BOOKS.Customer.map((c) => ({ id: c.Id, name: c.FullyQualifiedName }));
  assert.equal(matchCustomer('2318', customers).id, '11');
  assert.equal(matchCustomer('UPS 2179 Fresno', customers).id, '12');
  assert.equal(matchCustomer('UPS Store', customers).id, '13');
  assert.equal(matchCustomer('Riar residence', customers), null);
  // Two projects with the number: no guess.
  assert.equal(matchCustomer('2318', [...customers, { id: '14', name: 'Old:2318 warranty' }]), null);
});

test('sync copies invoices and tagged costs in; the board follows; money stays private', async () => {
  const { db, call, connectors, asked, a, b, c } = await setup();
  assert.equal((await call('pam', 'POST', '/api/quickbooks/sync')).status, 403);
  assert.equal((await call('bob', 'POST', '/api/quickbooks/sync')).status, 409);
  const done = await call('alice', 'POST', '/api/quickbooks/sync');
  assert.deepEqual([done.status, done.body], [200, { invoices: 3, costs: 3, linked: 2 }]);
  // Only read-only queries were sent.
  assert.ok(asked.every((sql) => sql.startsWith('select * from ')));
  // The refreshed tokens replaced the old ones, still sealed.
  const cipher = (await db.query(`SELECT token_cipher FROM connections WHERE provider = 'quickbooks'`)).rows[0].token_cipher;
  assert.deepEqual(await connectors.open(cipher), { accessToken: 'a2', refreshToken: 'r2', realmId: '999' });

  const st = (await call('alice', 'GET', '/api/quickbooks')).body;
  assert.ok(st.connected && st.syncedAt && st.syncError === null);
  assert.deepEqual(st.jobs.map((j) => [j.name, j.customerId, j.auto]), [['2318', '11', true], ['Riar residence', null, false], ['UPS 2179 Fresno', '12', true]]);
  assert.equal(st.customers.length, 3);

  const view = (await call('alice', 'GET', `/api/projects/${a.id}/quickbooks`)).body;
  assert.deepEqual(view.invoices.map((i) => [i.docNumber, i.memo, i.totalCents, i.balanceCents]), [['1050', null, 2750050, 2750050], ['1042', 'Deposit', 5500000, 0]]);
  // The untagged bill line is not this job's; the card refund counts against Materials.
  assert.deepEqual(view.costs, [{ category: 'Subcontractors', lines: 1, amountCents: 760000 }, { category: 'Materials', lines: 2, amountCents: 80000 }]);
  assert.equal((await call('alice', 'GET', `/api/projects/${b.id}/quickbooks`)).body, null);
  const board = (await call('alice', 'GET', '/api/project-money')).body.find((m) => m.projectId === a.id);
  assert.deepEqual([board.receivedCents, board.waitingCents, board.waitingSince], [5500000, 2750050, '2026-12-02']);
  // A billed line that QuickBooks money already covers is not waited on, as the Money tab and invoice page count it.
  const line = (await call('alice', 'POST', `/api/projects/${a.id}/payments`, { title: 'Contract', amountCents: 300000 })).body;
  await call('alice', 'PATCH', `/api/payments/${line.id}`, { billedOn: '2026-12-17' });
  const covered = (await call('alice', 'GET', '/api/project-money')).body.find((m) => m.projectId === a.id);
  assert.deepEqual([covered.receivedCents, covered.waitingCents, covered.waitingSince], [5500000, 0, null]);

  // A project manager sees the job but none of this; another company sees nothing.
  assert.equal((await call('pam', 'GET', `/api/projects/${a.id}/quickbooks`)).status, 403);
  assert.equal((await call('pam', 'GET', '/api/quickbooks')).status, 403);
  assert.equal((await call('bob', 'GET', `/api/projects/${a.id}/quickbooks`)).status, 404);
  assert.deepEqual((await call('bob', 'GET', '/api/quickbooks')).body.customers, []);

  // Changing a link drops what was copied in for the old one; the next sync fills the new.
  assert.equal((await call('alice', 'PUT', `/api/quickbooks/links/${a.id}`, { customerId: 'nope' })).status, 400);
  assert.equal((await call('pam', 'PUT', `/api/quickbooks/links/${a.id}`, { customerId: '13' })).status, 403);
  assert.equal((await call('alice', 'PUT', `/api/quickbooks/links/${c.id}`, {})).status, 204);
  assert.equal((await call('alice', 'GET', `/api/projects/${c.id}/quickbooks`)).body, null);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM qb_invoices WHERE project_id = $1', [c.id])).rows[0].n, 0);
  assert.equal((await call('alice', 'PUT', `/api/quickbooks/links/${b.id}`, { customerId: '12' })).status, 204);
  assert.equal(await syncAll({ db, connectors }), 1);
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${b.id}/quickbooks`)).body.invoices.map((i) => i.docNumber), ['1051']);
  // The expense accounts come in as the categories Reconcile offers (bank accounts are not spending).
  const account = (await call('alice', 'POST', '/api/reconcile/accounts', { name: 'Checking', kind: 'bank' })).body;
  const st2 = (await call('alice', 'POST', '/api/reconcile/statements', { accountId: account.id, month: '2026-11', fileName: 'nov.pdf', rows: [{ date: '2026-11-03', description: 'FEE', amountCents: -100 }] })).body;
  const offered = (await call('alice', 'GET', `/api/reconcile/statements/${st2.id}`)).body.categories;
  assert.ok(offered.includes('Labor:Framing/Drywall') && offered.includes('Permits') && offered.includes('Card payment'), offered.join(', '));
  assert.ok(!offered.includes('Checking'));
  // Saving the connection's choices keeps the list.
  await call('alice', 'PUT', '/api/connections/quickbooks', { invoices: true, payments: true });
  assert.ok((await db.query("SELECT settings->'categories' AS c FROM connections WHERE provider = 'quickbooks'")).rows[0].c.includes('Permits'));
});
