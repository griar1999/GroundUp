// A change-order document written from the job's change-order lines (0046):
// its amount is the lines' total, the lines are tied to it, signing it does
// not raise the contract a second time, and a cancelled one frees its lines.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

test('a change order written from the job lines changes no money when signed', async () => {
  const db = await freshDb();
  const { call, app } = testApp(db, { alice: person('alice'), bob: person('bob') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 4592', clientName: 'The UPS Store 4592' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 9069035, paymentStatusId: null });
  await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Permit Fees', amountCents: 690439, changeOrder: true });
  await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: '2nd Trip Charge Fee', amountCents: 50000, changeOrder: true });
  const lines = (await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body;
  const contract = async () => (await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents;
  assert.equal(await contract(), 9809474, 'each line raised the contract when it was added');
  assert.ok(lines.every((l) => l.documentId === null));
  const send = (ids, who = 'alice') => call(who, 'POST', `/api/projects/${job.id}/documents`, { kind: 'change_order', title: '4592 CO1', body: 'CHANGE ORDER', recipientName: 'Sam Signer', coverLineIds: ids, amountCents: 1 });

  assert.equal((await send(['not-an-id'])).status, 400);
  assert.equal((await send(lines.map((l) => l.id), 'bob')).status, 404, 'another company cannot reach the job');
  // Cancelled: the lines are free again and the contract is untouched.
  const first = (await send(lines.map((l) => l.id))).body;
  assert.equal(first.amountCents, 740439, 'the amount is the total of the lines, not what the browser sent');
  assert.equal((await send([lines[0].id])).status, 400, 'a line already on a live document cannot go on another');
  await call('alice', 'POST', `/api/documents/${first.id}/void`);
  assert.ok((await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body.every((l) => l.documentId === null));

  const doc = (await send(lines.map((l) => l.id))).body;
  assert.ok((await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body.every((l) => l.documentId === doc.id));
  const signed = await app.request(`http://localhost/api/public/sign/${doc.token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Sam Signer', strokes: [[[10, 10], [40, 60], [80, 20], [120, 70], [160, 30]], [[200, 40], [240, 80], [280, 40], [320, 90]]], agree: true }) });
  assert.equal(signed.status, 200);
  assert.equal(await contract(), 9809474, 'signing does not add the lines a second time');
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body.length, 2, 'and adds no payment line');

  // A change order typed by hand, covering no line, still adds its amount on signing, as before.
  const typed = (await call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'change_order', title: 'Extra door', body: 'Add a door', recipientName: 'Sam Signer', amountCents: 150000 })).body;
  await app.request(`http://localhost/api/public/sign/${typed.token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Sam Signer', strokes: [[[10, 10], [40, 60], [80, 20], [120, 70], [160, 30]], [[200, 40], [240, 80], [280, 40], [320, 90]]], agree: true }) });
  assert.equal(await contract(), 9959474);
});
