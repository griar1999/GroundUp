// tests/emailtrack.test.mjs
// Email tracking (src/services/emailtrack.js, db/migrations/0070_email_tracking.sql): an invoice or a document to
// sign is noted when emailed, with an open image added; the image counts opens; the client's invoice and signing
// pages count views; Resend's signed webhook marks delivered or bounced, and an unsigned call changes nothing; the
// trail is for money people of the same company only. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createMailer } from '../src/services/email.js';
import { genuine } from '../src/services/emailtrack.js';

const SECRET = `whsec_${btoa('test-webhook-secret-0123456789')}`;

async function setup() {
  const db = await freshDb();
  const sent = [];
  let n = 0;
  const mailer = createMailer({ apiKey: 'k', fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); n += 1; return new Response(JSON.stringify({ id: `re_${n}` }), { status: 200 }); } });
  const { call, app } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') }, { mailer, resendWebhookSecret: SECRET });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'approval', reminderDays: 3 });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'Pat Client', clientEmail: 'pat@client.example' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1000000 });
  return { db, call, app, job, sent };
}

/** A webhook call signed the way Resend (Svix) signs it. */
async function signed(app, event, secret = SECRET, at = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify(event);
  const raw = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`msg_1.${at}.${body}`)));
  return app.request('http://localhost/api/public/resend-events', { method: 'POST', headers: { 'svix-id': 'msg_1', 'svix-timestamp': String(at), 'svix-signature': `v1,${btoa(String.fromCharCode(...mac))}`, 'content-type': 'application/json' }, body });
}

test('an invoice email is tracked: sent, opened, delivered or bounced, and the invoice page viewed', async () => {
  const { call, app, job, sent } = await setup();
  const out = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body;
  assert.equal(out.emailed, true);
  const resendId = `re_${sent.length}`;
  const html = sent.at(-1).html;
  const pixel = html.match(/src="http:\/\/localhost\/api\/public\/open\/([0-9a-f-]{36})"/);
  assert.ok(pixel, 'the email carries the open image');
  assert.equal('track' in sent.at(-1), false, 'nothing about tracking is sent to the mail service');

  let trail = (await call('alice', 'GET', `/api/projects/${job.id}/email-trail`)).body;
  assert.equal(trail.emails.length, 1);
  const e = trail.emails[0];
  assert.deepEqual([e.kind, e.refId, e.to, e.provider, e.failed, e.openCount, e.deliveredAt], ['invoice', out.invoice.id, 'pat@client.example', 'resend', false, 0, null]);

  // Opened twice: the image answers a GIF either way, also for an id that does not exist.
  for (let i = 0; i < 2; i++) {
    const img = await app.request(`http://localhost/api/public/open/${pixel[1]}`);
    assert.equal(img.headers.get('content-type'), 'image/gif');
    assert.match(img.headers.get('cache-control'), /no-store/);
  }
  assert.equal((await app.request('http://localhost/api/public/open/not-an-id')).status, 200);

  // Resend says delivered (signed); an unsigned, wrongly signed or stale call is refused and changes nothing.
  assert.equal((await app.request('http://localhost/api/public/resend-events', { method: 'POST', body: JSON.stringify({ type: 'email.bounced', data: { email_id: resendId } }) })).status, 401);
  assert.equal((await signed(app, { type: 'email.bounced', data: { email_id: resendId } }, `whsec_${btoa('someone-else')}`)).status, 401);
  assert.equal((await signed(app, { type: 'email.bounced', data: { email_id: resendId } }, SECRET, Math.floor(Date.now() / 1000) - 3600)).status, 401);
  assert.equal((await signed(app, { type: 'email.delivered', data: { email_id: resendId } })).status, 200);

  // The client opens the invoice page three times.
  for (let i = 0; i < 3; i++) assert.equal((await app.request(`http://localhost/api/public/invoice/${out.link.split('#')[1]}`)).status, 200);

  trail = (await call('alice', 'GET', `/api/projects/${job.id}/email-trail`)).body;
  const t = trail.emails[0];
  assert.equal(t.openCount, 2);
  assert.ok(t.firstOpenedAt && t.lastOpenedAt && t.deliveredAt, 'opened and delivered times');
  assert.equal(t.bouncedAt, null, 'the refused calls changed nothing');
  assert.equal(trail.views[out.invoice.id].count, 3, 'the invoice page was viewed three times');

  // Money people of the same company only.
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/email-trail`)).status, 403);
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/email-trail`)).status, 404);
});

test('a change order to sign is tracked and its signing page views counted; a bounce is shown with its reason', async () => {
  const { call, app, job, sent } = await setup();
  const doc = (await call('alice', 'POST', `/api/projects/${job.id}/documents`, { kind: 'change_order', title: 'CO 1', body: 'Extra outlet', amountCents: 35000, recipientName: 'Pat Client', recipientEmail: 'pat@client.example' })).body;
  assert.ok(/\/api\/public\/open\//.test(sent.at(-1).html), 'the signing email carries the open image');
  const token = sent.at(-1).text.match(/\/sign#([A-Za-z0-9_-]+)/)[1];
  await app.request(`http://localhost/api/public/sign/${token}`);
  await app.request(`http://localhost/api/public/sign/${token}`);
  assert.equal((await signed(app, { type: 'email.bounced', data: { email_id: `re_${sent.length}`, bounce: { message: 'Mailbox does not exist' } } })).status, 200);
  const trail = (await call('alice', 'GET', `/api/projects/${job.id}/email-trail`)).body;
  const e = trail.emails.find((x) => x.refId === doc.id);
  assert.equal(e.kind, 'document');
  assert.ok(e.bouncedAt);
  assert.equal(e.bounceReason, 'Mailbox does not exist');
  assert.equal(trail.views[doc.id].count, 2, 'the signing page was viewed twice');
});

test('the webhook signature check', async () => {
  const headers = (sig, at) => new Headers({ 'svix-id': 'msg_1', 'svix-timestamp': String(at), 'svix-signature': sig });
  const now = 1_800_000_000_000;
  assert.equal(await genuine('', headers('v1,x', now / 1000), '{}', now), false, 'no secret, no trust');
  assert.equal(await genuine(SECRET, headers('v1,AAAA', now / 1000), '{}', now), false);
});
