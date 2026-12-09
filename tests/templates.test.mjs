// Templates (src/services/templates.js): each company's own wording for
// documents and for the signature-request email.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createMailer } from '../src/services/email.js';
import { fillMessage } from '../src/services/templates.js';

const STROKES = [[[10, 10], [40, 60], [80, 20], [120, 70], [160, 30]], [[200, 40], [240, 80], [280, 40], [320, 90]]];

async function setup() {
  const db = await freshDb();
  const sent = [];
  const mailer = createMailer({ apiKey: 'k', fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; } });
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), olga: person('olga'), carl: person('carl') }, { mailer });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['olga', 'office'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  sent.length = 0;
  return { db, call, job, sent };
}

test('fillMessage fills known fields, keeps unknown ones and tidies blanks', () => {
  const out = fillMessage({ subject: '{{company}} sent\n“{{Document}}”', body: 'Hello {{Client}},\n\n{{ Company }} sent {{Nope}}.\n\n\n' }, { Client: '', Company: 'Alpha', Document: 'CO 1' });
  assert.equal(out.subject, 'Alpha sent “CO 1”');
  assert.deepEqual(out.paragraphs, ['Hello,', 'Alpha sent {{Nope}}.']);
});

test('a new company gets the starter templates; they are its own', async () => {
  const { call } = await setup();
  const list = (await call('alice', 'GET', '/api/templates')).body;
  assert.deepEqual(list.map((t) => [t.kind, t.name, t.docKind, t.slot, t.isStarter]), [
    ['document', 'Contract', 'contract', null, true],
    ['document', 'Change order', 'change_order', null, true],
    ['message', 'Signature request', null, 'signature_request', true],
    ['message', 'Invoice', null, 'invoice', true],
    ['message', 'Milestone reminder', null, 'milestone_reminder', true],
    ['message', 'Construction schedule', null, 'construction_schedule', true],
  ]);
  assert.match(list[1].body, /\{\{New contract total\}\}/);
  // Office staff manage settings; crew see nothing; other companies are separate.
  assert.equal((await call('olga', 'GET', '/api/templates')).body.length, 6);
  assert.equal((await call('carl', 'GET', '/api/templates')).status, 403);
  const changed = await call('alice', 'PATCH', `/api/templates/${list[0].id}`, { name: 'Our contract', docKind: 'contract', body: 'New words for {{Client}}' });
  assert.equal(changed.body.name, 'Our contract');
  assert.equal((await call('bob', 'PATCH', `/api/templates/${list[0].id}`, { name: 'X', docKind: 'contract', body: 'x' })).status, 404);
  assert.equal((await call('bob', 'GET', '/api/templates')).body[0].name, 'Contract');
});

test('document templates are added, checked and removed; messages are fixed', async () => {
  const { call } = await setup();
  const made = await call('olga', 'POST', '/api/templates', { name: ' Lien release ', docKind: 'other', body: 'I release {{Company}}.' });
  assert.deepEqual([made.status, made.body.name, made.body.docKind, made.body.isStarter], [200, 'Lien release', 'other', false]);
  assert.equal((await call('carl', 'POST', '/api/templates', { name: 'x', docKind: 'other', body: 'x' })).status, 403);
  for (const bad of [{ name: '', docKind: 'other', body: 'x' }, { name: 'x', docKind: 'invoice', body: 'x' }, { name: 'x', docKind: 'other', body: '' }, { name: 'x', docKind: 'other', body: 'x'.repeat(8001) }]) {
    assert.equal((await call('alice', 'POST', '/api/templates', bad)).status, 400);
  }
  const message = (await call('alice', 'GET', '/api/templates')).body.find((t) => t.kind === 'message');
  assert.equal((await call('alice', 'DELETE', `/api/templates/${message.id}`)).status, 404);
  assert.equal((await call('alice', 'PATCH', `/api/templates/${message.id}`, { name: 'Signature request', subject: '', body: 'x' })).status, 400);
  assert.equal((await call('alice', 'DELETE', `/api/templates/${made.body.id}`)).status, 204);
  assert.equal((await call('alice', 'GET', '/api/templates')).body.length, 6);
});

test('the signing email uses the company wording and always keeps the link', async () => {
  const { call, job, sent } = await setup();
  const message = (await call('alice', 'GET', '/api/templates')).body.find((t) => t.kind === 'message');
  await call('alice', 'PATCH', `/api/templates/${message.id}`, { name: 'Signature request', subject: 'Please sign {{Document}}', body: 'Hi {{Client}},\n\nThanks for choosing {{Company}}.' });
  const doc = (await call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'other', title: 'Lien release', body: 'I release Alpha.', recipientName: 'Pat Client', recipientEmail: 'pat@example.com' })).body;
  assert.equal(doc.emailed, true);
  assert.equal(doc.wording, undefined, 'the wording is not sent to the screen');
  assert.equal(doc.kind, 'other');
  const mail = sent[0];
  assert.equal(mail.subject, 'Please sign Lien release');
  assert.match(mail.text, /^Hi Pat Client,\n\nThanks for choosing Alpha Builders\.\n\nReview and sign: http:\/\/localhost\/sign#/);
  assert.match(mail.text, /Please do not forward it\.$/);
  assert.ok(mail.text.includes(doc.token));
  // A new link is worded the same way.
  await call('alice', 'POST', `/api/documents/${doc.id}/link`);
  assert.equal(sent[1].subject, 'Please sign Lien release');
  // Signing an "other" document records the signature and changes no money.
  const link = (await call('alice', 'POST', `/api/documents/${doc.id}/link`)).body;
  const signed = await call('alice', 'POST', `/api/public/sign/${link.token}`, { name: 'Pat Client', strokes: STROKES, agree: true });
  assert.equal(signed.status, 200);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents, null);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body.length, 0);
});

test('templates go with the documents module', async () => {
  const { call } = await setup();
  await call('alice', 'PUT', '/api/modules/documents', { on: false });
  const res = await call('alice', 'GET', '/api/templates');
  assert.deepEqual([res.status, res.body.error], [403, 'module_off']);
});
