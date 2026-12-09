// tests/email.test.mjs
// Outgoing email (src/services/email.js) and the routes that send it: team
// invitations, signing links and the "signed" note. Resend is replaced by a
// recorder; nothing leaves the machine.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createMailer } from '../src/services/email.js';

const STROKES = [[[10, 10], [40, 60], [80, 20], [120, 70], [160, 30]], [[200, 40], [240, 80], [280, 40], [320, 90]]];

async function setup({ apiKey = 'test-key', ok = true } = {}) {
  const db = await freshDb();
  const sent = [];
  const mailer = createMailer({
    apiKey,
    fetchImpl: async (url, init) => {
      sent.push({ url, auth: init.headers.authorization, ...JSON.parse(init.body) });
      return { ok, status: ok ? 200 : 500 };
    },
  });
  const { call } = testApp(db, { alice: person('alice'), dana: person('dana') }, { mailer });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha <b>Builders</b>' });
  return { call, sent };
}

test('an invitation is emailed with its one-time link', async () => {
  const { call, sent } = await setup();
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'Dana@Example.com', role: 'crew' })).body;
  assert.equal(inv.emailed, true);
  assert.equal(sent.length, 1);
  const mail = sent[0];
  assert.equal(mail.url, 'https://api.resend.com/emails');
  assert.equal(mail.auth, 'Bearer test-key');
  assert.deepEqual(mail.to, ['dana@example.com']);
  // The company is the sender's name; the address stays Metivo's, and the
  // angle brackets typed into the company name cannot change it.
  assert.equal(mail.from, 'Alpha bBuilders/b via Tectura <noreply@tecturainc.com>');
  assert.match(mail.subject, /^Join Alpha <b>Builders<\/b> on Tectura$/);
  assert.ok(mail.text.includes(`/invite?token=${inv.token}`));
  // What people typed is escaped in the HTML part.
  assert.ok(mail.html.includes('Alpha &lt;b&gt;Builders&lt;/b&gt;'));
  assert.ok(!mail.html.includes('<b>Builders</b>'));
  // The emailed link really works.
  assert.equal((await call('dana', 'POST', '/api/invitations/accept', { token: inv.token })).status, 200);
});

test('without a key, or when Resend fails, the work is still saved and the link returned', async () => {
  for (const options of [{ apiKey: '' }, { ok: false }]) {
    const { call, sent } = await setup(options);
    const inv = await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'crew' });
    assert.equal(inv.status, 200);
    assert.equal(inv.body.emailed, false);
    assert.ok(inv.body.token);
    assert.equal(sent.length, options.apiKey === '' ? 0 : 1);
    assert.equal((await call('alice', 'GET', '/api/invitations')).body.length, 1);
  }
});

test('a signing link is emailed to the client, and the sender hears when it is signed', async () => {
  const { call, sent } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  const send = (extra) => call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'contract', title: 'Agreement', body: 'Build it.', recipientName: 'Pat', ...extra });

  assert.equal((await send({ recipientEmail: 'not-an-email' })).status, 400);
  // No address: saved, nothing emailed.
  const quiet = (await send({})).body;
  assert.deepEqual([quiet.emailed, sent.length], [false, 0]);

  const doc = (await send({ recipientEmail: 'Pat@Client.com' })).body;
  assert.equal(doc.emailed, true);
  assert.equal(doc.recipientEmail, 'pat@client.com');
  assert.deepEqual(sent[0].to, ['pat@client.com']);
  assert.ok(sent[0].text.includes(`/sign#${doc.token}`));
  assert.equal(sent[0].reply_to, 'alice@example.com');
  // The line break typed into a title cannot add a header or a second line.
  const odd = (await send({ title: 'A\r\nBcc: x@evil.test', recipientEmail: 'pat@client.com' }));
  if (odd.status === 200) assert.ok(!/[\r\n]/.test(sent.at(-1).subject));

  // A new link is emailed again and replaces the old one.
  const before = sent.length;
  const renewed = (await call('alice', 'POST', `/api/documents/${doc.id}/link`)).body;
  assert.equal(renewed.emailed, true);
  assert.ok(sent[before].text.includes(`/sign#${renewed.token}`));

  // Signing tells the sender, and the client never sees the sender's address.
  const signed = await call('nobody', 'POST', `/api/public/sign/${renewed.token}`, { name: 'Pat Client', strokes: STROKES, agree: true });
  assert.equal(signed.status, 200);
  assert.ok(!JSON.stringify(signed.body).includes('alice@example.com'));
  const note = sent.at(-1);
  assert.deepEqual(note.to, ['alice@example.com']);
  assert.equal(note.subject, 'Signed: Agreement');
  assert.equal(note.from, 'Tectura <noreply@tecturainc.com>');
  assert.ok(note.text.includes(`/#/jobs/${job.id}/docs/${doc.id}`));
});
