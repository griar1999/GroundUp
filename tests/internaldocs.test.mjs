// tests/internaldocs.test.mjs
// Settings → Internal documents (migration 0080, src/services/internaldocs.js) and the Team page's admin account:
// only owners and office managers keep, see and send documents; a secure one goes as a 7-day link of each recipient's
// own (never attached), others as an attachment, one message per recipient from the sender's own Gmail; the To box
// suggests names and addresses and takes at most 10. Office managers see pay; only the admin account is flagged.
// Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
function fakeGoogle() {
  const g = { sent: [] };
  g.fetch = async (url, init) => {
    const u = String(url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.includes('/messages/send')) { g.sent.push(atob(JSON.parse(init.body).raw.replace(/-/g, '+').replace(/_/g, '/'))); return json({ id: 'm', threadId: 't' }); }
    if (u.includes('userinfo')) return json({ email: 'alice@example.com' });
    if (u.includes('/threads')) return json({ threads: [] });
    if (u.includes('/profile')) return json({ historyId: '1' });
    return json({ access_token: 'a', refresh_token: 'r', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify' });
  };
  return g;
}

const PDF = new TextEncoder().encode('%PDF-1.4 test document');

test('Internal documents: kept, suggested, sent as attachment or 7-day link; owners and office only', async () => {
  const g = fakeGoogle();
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, g.fetch);
  const { app, call } = testApp(db, { alice: person('alice'), olga: person('olga'), pam: person('pam'), bob: person('bob') }, { connectors });
  // Files go up as they are (not JSON); public links are opened with nobody signed in.
  const raw = async (who, method, path, bytes) => {
    const res = await app.request(path, { method, headers: who ? { 'x-test-user': who, 'content-type': 'application/octet-stream' } : {}, body: bytes });
    const text = await res.text();
    return { status: res.status, body: (res.headers.get('content-type') ?? '').includes('json') && text ? JSON.parse(text) : text };
  };
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['olga', 'office'], ['pam', 'pm']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  await call('alice', 'POST', '/api/clients', { name: 'UPS Group', contactName: 'Tiana Feghali' });
  const client = (await call('alice', 'GET', '/api/clients')).body[0];
  await call('alice', 'POST', `/api/clients/${client.id}/contacts`, { name: 'Tiana Feghali', email: 'tiana@ups.example' });

  // Adding: a file sent as it is; wire instructions are secure by default.
  const add = (who, query, bytes = PDF) => raw(who, 'POST', `/api/internal-documents?${query}`, bytes);
  const w4 = await add('alice', 'name=W4-2026.pdf&kind=w4');
  assert.equal(w4.status, 200);
  const wire = (await add('alice', 'name=wire.pdf&kind=wire&title=Wire%20instructions')).body;
  assert.equal(wire.secure, true);
  assert.equal((await add('alice', 'name=notes.txt&kind=other', new TextEncoder().encode('plain words'))).status, 400, 'not a kept file type');
  assert.equal((await add('pam', 'name=x.pdf')).status, 403, 'project managers cannot');
  assert.equal((await call('olga', 'GET', '/api/internal-documents')).body.length, 2, 'office managers can');
  assert.equal((await call('bob', 'GET', '/api/internal-documents')).body.length, 0, 'another company sees none');

  // Suggestions: from the company's people by name or address.
  const found = (await call('alice', 'GET', '/api/internal-documents/recipients?q=tia')).body;
  assert.ok(found.some((r) => r.email === 'tiana@ups.example' && r.name === 'Tiana Feghali'));

  // Sending needs the sender's own Gmail.
  const doc = w4.body;
  assert.equal((await call('alice', 'POST', `/api/internal-documents/${doc.id}/send`, { to: ['a@example.com'] })).status, 409);
  const start = new URL((await call('alice', 'POST', '/api/connections/gmail/connect')).body.url);
  await app.request(`/api/connections/callback?state=${start.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': 'alice' } });

  // Attachment: one message per person, the file attached.
  const out = (await call('alice', 'POST', `/api/internal-documents/${doc.id}/send`, { to: 'a@example.com, Tiana <tiana@ups.example>' })).body;
  assert.deepEqual(out, { sent: 2, total: 2 });
  assert.equal(g.sent.length, 2);
  assert.match(g.sent[0], /^To: a@example\.com\r\n/);
  assert.match(g.sent[0], /Content-Disposition: attachment/);
  assert.equal((await call('alice', 'POST', `/api/internal-documents/${doc.id}/send`, { to: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`) })).status, 400, 'at most 10');
  assert.equal((await call('alice', 'POST', `/api/internal-documents/${doc.id}/send`, { to: 'not an address' })).status, 400);

  // Secure: a link of its own, no attachment; it opens the file until it expires.
  g.sent.length = 0;
  await call('alice', 'POST', `/api/internal-documents/${wire.id}/send`, { to: ['bank@example.com'] });
  assert.equal(g.sent.length, 1);
  assert.doesNotMatch(g.sent[0], /Content-Disposition: attachment/);
  const html = g.sent[0];
  // The message's text parts are base64 in lines of 76: decode each run of such lines.
  const decoded = (html.match(/(?:^[A-Za-z0-9+/=]+\r?$\n?)+/gm) ?? []).map((run) => { try { return Buffer.from(run.replace(/\s/g, ''), 'base64').toString('utf8'); } catch { return ''; } }).join(' ');
  const token = decoded.match(/internal-doc\/([0-9a-f]{64})/)[1];
  const opened = await raw(null, 'GET', `/api/public/internal-doc/${token}`);
  assert.equal(opened.status, 200);
  await db.query("UPDATE internal_document_links SET expires_at = now() - interval '1 minute'");
  assert.equal((await raw(null, 'GET', `/api/public/internal-doc/${token}`)).status, 410);
  assert.equal((await raw(null, 'GET', `/api/public/internal-doc/${'0'.repeat(64)}`)).status, 410);
});

test('Team: office managers see pay; the admin account is the one who started the company', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), olga: person('olga'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  for (const [who, role] of [['olga', 'office'], ['pam', 'pm']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const pam = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'pam@example.com');
  await call('alice', 'PUT', `/api/members/${pam.id}/pay`, { amountCents: 3000, per: 'hour' });
  assert.deepEqual((await call('olga', 'GET', '/api/members')).body.find((m) => m.id === pam.id).pay, { amountCents: 3000, per: 'hour', hoursPerDay: null });
  assert.ok((await call('pam', 'GET', '/api/members')).body.every((m) => !('pay' in m)), 'project managers never receive pay');
  assert.equal((await call('olga', 'PUT', `/api/members/${pam.id}/pay`, { amountCents: 1, per: 'hour' })).status, 403, 'office cannot change it');
  assert.equal((await call('alice', 'GET', '/api/me')).body.current.companyAdmin, true);
  assert.equal((await call('olga', 'GET', '/api/me')).body.current.companyAdmin, false);
});
