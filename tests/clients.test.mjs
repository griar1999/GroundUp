// Clients (src/services/clients.js): jobs are grouped under client records,
// the profile gathers jobs, invoices, payments and documents, and only the
// people who run jobs (and, for money, those who may see money) get any of it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createMailer } from '../src/services/email.js';
import { withTenant } from '../src/db/tenant.js';

async function setup() {
  const db = await freshDb();
  const sent = [];
  const mailer = createMailer({ apiKey: 'k', fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; } });
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { mailer });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  sent.length = 0;
  return { db, call, sent };
}

test('jobs with the same client name share one client; renaming follows through', async () => {
  const { call } = await setup();
  const a = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'UPS Group', clientPhone: '661-555-0142' })).body;
  const b = (await call('pam', 'POST', '/api/projects', { name: 'UPS 5510', clientName: '  ups group ' })).body;
  const c = (await call('alice', 'POST', '/api/projects', { name: 'No client yet' })).body;
  assert.equal(a.clientId, b.clientId);
  assert.equal(c.clientId, null);
  let list = (await call('alice', 'GET', '/api/clients')).body;
  assert.deepEqual(list.map((x) => [x.name, x.jobs, x.phone, x.owesCents]), [['UPS Group', 2, '661-555-0142', 0]]);
  // Typing a client on the third job creates a second client; clearing it unlinks.
  assert.ok((await call('alice', 'PATCH', `/api/projects/${c.id}`, { clientName: 'Dr. Patel' })).body.clientId);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${c.id}`, { clientName: '' })).body.clientId, null);
  // A rename shows on the client's jobs; two clients cannot share a name.
  await call('alice', 'PATCH', `/api/clients/${a.clientId}`, { name: 'UPS Store Franchise Group', billingEmail: 'ap@ups.example', paymentTerms: 'Net 15' });
  assert.equal((await call('alice', 'GET', `/api/projects/${b.id}`)).body.clientName, 'UPS Store Franchise Group');
  assert.equal((await call('alice', 'POST', '/api/clients', { name: 'dr. patel' })).status, 409);
  // Archiving keeps the profile and its jobs; it only flags the client. It can be undone.
  const gone = (await call('alice', 'PATCH', `/api/clients/${a.clientId}`, { archived: true })).body;
  assert.equal(gone.archived, true);
  assert.ok(gone.jobs.length > 0);
  assert.equal((await call('alice', 'GET', '/api/clients')).body.find((c) => c.id === a.clientId).archived, true);
  assert.equal((await call('alice', 'PATCH', `/api/clients/${a.clientId}`, { archived: 'yes' })).status, 400);
  assert.equal((await call('alice', 'PATCH', `/api/clients/${a.clientId}`, { archived: false })).body.archived, false);
  assert.equal((await call('alice', 'POST', '/api/clients', { name: '' })).status, 400);
  // A client with jobs stays; one without can go.
  assert.equal((await call('alice', 'DELETE', `/api/clients/${a.clientId}`)).status, 409);
  const patel = (await call('alice', 'GET', '/api/clients')).body.find((x) => x.name === 'Dr. Patel');
  assert.equal((await call('alice', 'DELETE', `/api/clients/${patel.id}`)).status, 204);
  // Contacts.
  const contact = (await call('pam', 'POST', `/api/clients/${a.clientId}/contacts`, { name: 'Dana Reyes', title: 'Project manager', phone: '661-555-0100' })).body;
  assert.equal((await call('pam', 'PATCH', `/api/client-contacts/${contact.id}`, { name: 'Dana R.', title: 'PM' })).body.name, 'Dana R.');
  assert.equal((await call('bob', 'DELETE', `/api/client-contacts/${contact.id}`)).status, 404);
  assert.equal((await call('alice', 'GET', `/api/clients/${a.clientId}`)).body.contacts.length, 1);
});

test('the profile gathers the money for people who may see it, and invoices go to the billing email', async () => {
  const { call, sent } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'UPS Group', clientEmail: 'pat@ups.example' })).body;
  await call('alice', 'PATCH', `/api/clients/${job.clientId}`, { billingEmail: 'ap@ups.example', taxId: '12-3456789' });
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 10000000, paymentStatusId: null });
  const dep = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Deposit', amountCents: 1000000 })).body;
  await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Start', amountCents: 4000000 });
  await call('alice', 'POST', `/api/payments/${dep.id}/invoice`);
  assert.deepEqual(sent.at(-1).to, ['ap@ups.example']);
  await call('alice', 'POST', `/api/projects/${job.id}/receipts`, { amountCents: 400000, receivedOn: '2026-12-04', method: 'check', reference: '5521', paymentId: dep.id });
  const full = (await call('alice', 'GET', `/api/clients/${job.clientId}`)).body;
  assert.deepEqual(full.money, { contractCents: 10000000, invoicedCents: 1000000, paidCents: 400000, owesCents: 600000 });
  assert.deepEqual([full.taxId, full.jobs[0].contractCents, full.invoices[0].number, full.invoices[0].paidCents], ['12-3456789', 10000000, 1001, 400000]);
  assert.equal((await call('alice', 'GET', '/api/clients')).body[0].owesCents, 600000);
  // A project manager sees the client and its jobs, but no money and no tax ID, and cannot set one.
  const pm = (await call('pam', 'GET', `/api/clients/${job.clientId}`)).body;
  assert.deepEqual([pm.money, pm.taxId, pm.invoices, pm.documents, pm.jobs[0].contractCents, pm.jobs.length], [null, undefined, undefined, undefined, undefined, 1]);
  assert.equal((await call('pam', 'GET', '/api/clients')).body[0].owesCents, undefined);
  await call('pam', 'PATCH', `/api/clients/${job.clientId}`, { taxId: '00-0000000', notes: 'Text first' });
  assert.deepEqual([(await call('alice', 'GET', `/api/clients/${job.clientId}`)).body.taxId, (await call('alice', 'GET', `/api/clients/${job.clientId}`)).body.notes], ['12-3456789', 'Text first']);
});

test('crew, guests and other companies get no clients, in the API and in the database', async () => {
  const { db, call } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'UPS Group' })).body;
  for (const who of ['carl']) {
    assert.equal((await call(who, 'GET', '/api/clients')).status, 403);
    assert.equal((await call(who, 'GET', `/api/clients/${job.clientId}`)).status, 403);
  }
  assert.deepEqual((await call('bob', 'GET', '/api/clients')).body, []);
  assert.equal((await call('bob', 'GET', `/api/clients/${job.clientId}`)).status, 404);
  assert.equal((await call('bob', 'PATCH', `/api/clients/${job.clientId}`, { name: 'Mine' })).status, 404);
  const carl = (await call('alice', 'GET', '/api/members')).body.find((m) => m.role === 'crew');
  const company = (await call('alice', 'GET', '/api/me')).body.current.companyId;
  for (const role of ['crew', 'guest']) {
    const rows = await withTenant(db, { companyId: company, userId: carl.userId, role }, async (tx) => [
      (await tx.query('SELECT 1 FROM clients')).rows.length, (await tx.query('SELECT 1 FROM client_contacts')).rows.length]);
    assert.deepEqual(rows, [0, 0], role);
  }
});

test('the Mailing address typed on a job is the client\'s Corp address, kept once on the client', async () => {
  const { call } = await setup();
  const a = (await call('alice', 'POST', '/api/projects', { name: 'LC 2', clientName: 'Cedars Group', mailingAddress: { addressLine: '1 Main St', city: 'Bakersfield', region: 'CA', postalCode: '93301' } })).body;
  let client = (await call('alice', 'GET', `/api/clients/${a.clientId}`)).body;
  assert.deepEqual([client.addressLine, client.city, client.region, client.postalCode], ['1 Main St', 'Bakersfield', 'CA', '93301']);
  // Changed from another job of the same client, with no other job change: the one client address follows.
  const b = (await call('pam', 'POST', '/api/projects', { name: 'LC 3', clientName: 'Cedars Group' })).body;
  assert.equal((await call('pam', 'PATCH', `/api/projects/${b.id}`, { mailingAddress: { addressLine: '9 Oak Ave' } })).status, 200);
  client = (await call('alice', 'GET', `/api/clients/${a.clientId}`)).body;
  assert.deepEqual([client.addressLine, client.city], ['9 Oak Ave', 'Bakersfield']);
  // A job saved without it leaves the address alone; crew cannot change it.
  await call('alice', 'PATCH', `/api/projects/${a.id}`, { name: 'LC 2b' });
  assert.equal((await call('alice', 'GET', `/api/clients/${a.clientId}`)).body.addressLine, '9 Oak Ave');
  assert.notEqual((await call('carl', 'PATCH', `/api/projects/${a.id}`, { mailingAddress: { addressLine: 'x' } })).status, 200);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${a.id}`, { mailingAddress: 'nope' })).status, 400);
});

test('Client form contact name: added as the first contact, renamed later, left alone when empty', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const made = (await call('alice', 'POST', '/api/clients', { name: "Mike's Red Tacos", contactName: 'Tiana Feghali' })).body;
  assert.deepEqual(made.contacts.map((k) => k.name), ['Tiana Feghali']);
  assert.equal((await call('alice', 'GET', '/api/clients')).body.find((c) => c.id === made.id).contact, 'Tiana Feghali');
  const renamed = (await call('alice', 'PATCH', `/api/clients/${made.id}`, { contactName: 'Tiana F.' })).body;
  assert.deepEqual(renamed.contacts.map((k) => k.name), ['Tiana F.']);
  const kept = (await call('alice', 'PATCH', `/api/clients/${made.id}`, { contactName: '' })).body;
  assert.deepEqual(kept.contacts.map((k) => k.name), ['Tiana F.']);
  const none = (await call('alice', 'POST', '/api/clients', { name: 'No Contact Co' })).body;
  assert.equal(none.contacts.length, 0);
});
