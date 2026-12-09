// tests/documents.test.mjs
// Checks for contracts and change orders sent for electronic signature
// (src/services/documents.js, db/migrations/0011_documents.sql): who may send
// and see them, that the client's link reaches exactly one document, that a
// signature is recorded once with its evidence, and what signing changes on
// the job. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withTenant } from '../src/db/tenant.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64');
const STROKES = [[[10, 10], [40, 60], [80, 20], [120, 70], [160, 30]], [[200, 40], [240, 80], [280, 40], [320, 90]]];

async function setup() {
  const db = await freshDb();
  const sessions = { alice: person('alice'), bob: person('bob'), dana: person('dana') };
  const { app, call } = testApp(db, sessions);
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'crew' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  // The client has no session at all: no test-user header.
  const client = async (method, path, body) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'TestPhone/1.0' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const ctxFor = async (user) => {
    const me = (await call(user, 'GET', '/api/me')).body;
    return { companyId: me.current.companyId, userId: me.user.id, role: me.current.role, permissions: me.current.permissions };
  };
  return { db, call, client, job, ctxFor };
}

test('a contract is sent, read and signed by the client, and comes back to the job signed', async () => {
  const { db, call, client, job } = await setup();
  const sent = await call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'contract', title: 'Construction agreement', recipientName: 'Pat Client', fileName: 'CA.pdf', fileBase64: PDF });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.status, 'sent');
  assert.match(sent.body.token, /^[A-Za-z0-9_-]{43}$/);
  const { token, id } = sent.body;

  // Only a scrambled copy of the link's secret is stored, and it is never listed.
  assert.ok(!JSON.stringify((await db.query('SELECT * FROM documents')).rows).includes(token));
  const listed = (await call('alice', 'GET', `/api/projects/${job.id}/documents`)).body;
  assert.equal(listed.length, 1);
  assert.ok(!('token' in listed[0]) && !JSON.stringify(listed).includes(PDF));

  // The client, with no login, sees this document and can open its PDF.
  const view = await client('GET', `/api/public/sign/${token}`);
  assert.equal(view.status, 200);
  assert.deepEqual([view.body.companyName, view.body.jobName, view.body.title, view.body.status, view.body.hasFile], ['Alpha Builders', 'UPS 6626', 'Construction agreement', 'sent', true]);
  assert.equal(view.headers.get('cache-control'), 'no-store');
  const file = await client('GET', `/api/public/sign/${token}/file`);
  assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.ok(file.body.toString().startsWith('%PDF-'));

  // A signature needs a name, a drawn signature and agreement.
  const sign = (body) => client('POST', `/api/public/sign/${token}`, body);
  assert.equal((await sign({ name: '', strokes: STROKES, agree: true })).status, 400);
  assert.equal((await sign({ name: 'Pat Client', strokes: STROKES, agree: false })).status, 400);
  assert.equal((await sign({ name: 'Pat Client', strokes: [[[1, 1]]], agree: true })).status, 400);
  assert.equal((await sign({ name: 'Pat Client', strokes: [[[1, 1], [5000, 5]]], agree: true })).status, 400);
  assert.equal((await call('alice', 'GET', `/api/documents/${id}`)).body.status, 'sent');

  const signed = await sign({ name: 'Pat Client', strokes: STROKES, agree: true });
  assert.equal(signed.status, 200);
  assert.equal(signed.body.status, 'signed');
  // Signed once only.
  assert.equal((await sign({ name: 'Someone Else', strokes: STROKES, agree: true })).status, 409);

  // Back on the job: signed, with the evidence, and the job's signature status moved on.
  const record = (await call('alice', 'GET', `/api/documents/${id}`)).body;
  assert.deepEqual([record.status, record.signedName, record.signedIp, record.signedUserAgent], ['signed', 'Pat Client', '203.0.113.9', 'TestPhone/1.0']);
  assert.deepEqual(record.signatureStrokes, STROKES);
  assert.match(record.fileSha256, /^[0-9a-f]{64}$/);
  const labels = (await call('alice', 'GET', '/api/settings/statuses')).body;
  const signedLabel = labels.find((l) => l.kind === 'signature' && l.isClosed);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}`)).body.signatureStatusId, signedLabel.id);

  // A signed document is final.
  assert.equal((await call('alice', 'POST', `/api/documents/${id}/void`)).status, 409);
  assert.equal((await call('alice', 'POST', `/api/documents/${id}/link`)).status, 409);
  assert.ok((await call('alice', 'GET', '/api/audit')).body.some((a) => a.action === 'document.signed'));
});

test('a signed change order is added to the contract and gets its own payment line, once', async () => {
  const { call, client, job } = await setup();
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 11009500 });
  const send = (body) => call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'change_order', ...body });
  assert.equal((await send({ title: 'No amount', body: 'Work' })).status, 400);
  assert.equal((await send({ title: 'Nothing to agree to', amountCents: 100 })).status, 400);
  assert.equal((await send({ title: 'Not a PDF', amountCents: 100, fileBase64: Buffer.from('<html>').toString('base64') })).status, 400);

  const add = (await send({ title: 'Change order 1: extra outlets', body: 'Add six outlets on the north wall.', amountCents: 150000 })).body;
  const less = (await send({ title: 'Change order 2: omit shelving', body: 'Shelving removed from scope.', amountCents: -25000 })).body;
  // Nothing changes until the client signs.
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents, 11009500);

  const sign = (token) => client('POST', `/api/public/sign/${token}`, { name: 'Pat Client', strokes: STROKES, agree: true });
  assert.equal((await sign(add.token)).status, 200);
  assert.equal((await sign(add.token)).status, 409);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents, 11159500);
  let payments = (await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body;
  assert.deepEqual(payments.map((p) => [p.title, p.amountCents]), [['Change order 1: extra outlets', 150000]]);

  // A change order that takes money off lowers the contract and adds no bill.
  assert.equal((await sign(less.token)).status, 200);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents, 11134500);
  payments = (await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body;
  assert.equal(payments.length, 1);
});

test('signing links: wrong, cancelled, replaced and expired links all read as not found', async () => {
  const { db, call, client, job } = await setup();
  const doc = (await call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'contract', title: 'Agreement', body: 'Terms.' })).body;
  for (const bad of ['x', 'a'.repeat(43), `${doc.token}x`, '../../api/me']) {
    assert.equal((await client('GET', `/api/public/sign/${encodeURIComponent(bad)}`)).status, 404, bad);
  }
  // No PDF attached: the file address is not found either.
  assert.equal((await client('GET', `/api/public/sign/${doc.token}/file`)).status, 404);

  // A new link replaces the old one.
  const renewed = (await call('alice', 'POST', `/api/documents/${doc.id}/link`)).body;
  assert.notEqual(renewed.token, doc.token);
  assert.equal((await client('GET', `/api/public/sign/${doc.token}`)).status, 404);
  assert.equal((await client('GET', `/api/public/sign/${renewed.token}`)).status, 200);

  // An expired link stops working.
  await db.query("UPDATE documents SET expires_at = now() - interval '1 minute' WHERE id = $1", [doc.id]);
  assert.equal((await client('GET', `/api/public/sign/${renewed.token}`)).status, 404);
  assert.equal((await client('POST', `/api/public/sign/${renewed.token}`, { name: 'Pat', strokes: STROKES, agree: true })).status, 404);

  // A cancelled document cannot be signed.
  const other = (await call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'contract', title: 'Second', body: 'Terms.' })).body;
  assert.equal((await call('alice', 'POST', `/api/documents/${other.id}/void`)).body.status, 'void');
  assert.equal((await client('POST', `/api/public/sign/${other.token}`, { name: 'Pat', strokes: STROKES, agree: true })).status, 404);
});

test('crew and other companies cannot see, send or cancel documents, in the API or the database', async () => {
  const { db, call, job, ctxFor } = await setup();
  const doc = (await call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'contract', title: 'Agreement', fileName: 'CA.pdf', fileBase64: PDF })).body;

  for (const user of ['dana', 'bob']) {
    const expected = user === 'dana' ? 403 : 404;
    assert.equal((await call(user, 'GET', `/api/projects/${job.id}/documents`)).status, expected);
    assert.equal((await call(user, 'POST', `/api/projects/${job.id}/documents`, { kind: 'contract', title: 'X', body: 'Y' })).status, expected);
    assert.equal((await call(user, 'GET', `/api/documents/${doc.id}`)).status, expected);
    assert.equal((await call(user, 'GET', `/api/documents/${doc.id}/file`)).status, expected);
    assert.equal((await call(user, 'POST', `/api/documents/${doc.id}/void`)).status, expected);
    assert.equal((await call(user, 'POST', `/api/documents/${doc.id}/link`)).status, expected);
  }
  for (const user of ['dana', 'bob']) {
    const ctx = await ctxFor(user);
    await withTenant(db, ctx, async (tx) => {
      assert.equal((await tx.query('SELECT * FROM documents')).rows.length, 0);
      assert.equal((await tx.query("UPDATE documents SET status = 'void'")).affectedRows, 0);
    });
  }
  // Even the owner's own database role cannot forge a signature or delete a record.
  const alice = await ctxFor('alice');
  await assert.rejects(
    withTenant(db, alice, (tx) => tx.query("UPDATE documents SET status = 'signed', signed_at = now(), signed_name = 'Forged', signature_strokes = '[]'::jsonb")),
    /row-level security/,
  );
  await assert.rejects(withTenant(db, alice, (tx) => tx.query('DELETE FROM documents')), /permission denied/);
  // The owner can open the PDF.
  const res = await call('alice', 'GET', `/api/documents/${doc.id}`);
  assert.equal(res.body.hasFile, true);
});
