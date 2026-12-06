// E-mail history (src/services/mail.js): read from the signed-in person's own Gmail, only for
// the addresses on one coordinator's or client's profile, tied to jobs by the subject, never
// across people or companies, and never without a connection.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');

async function setup() {
  const asked = [];
  const box = {
    m1: { id: 'm1', threadId: 't1', internalDate: String(Date.UTC(2026, 11, 4, 18)), labelIds: ['INBOX'], payload: { headers: [{ name: 'Subject', value: 'Re: UPS 6626 floor schedule' }, { name: 'From', value: 'Eddie Sample <eddie@example.com>' }] } },
    m2: { id: 'm2', threadId: 't2', internalDate: String(Date.UTC(2026, 11, 2, 18)), labelIds: ['SENT'], payload: { headers: [{ name: 'subject', value: 'Lunch' }, { name: 'from', value: 'alice@example.com' }] } },
  };
  const fakeGoogle = async (url) => {
    const u = String(url);
    asked.push(u);
    if (u.includes('/messages?')) return new Response(JSON.stringify({ messages: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200 });
    if (u.includes('/messages/')) return new Response(JSON.stringify(box[u.split('/messages/')[1].split('?')[0]]), { status: 200 });
    if (u.includes('userinfo')) return new Response(JSON.stringify({ email: 'alice@example.com' }), { status: 200 });
    return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly' }), { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, fakeGoogle);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const connect = async (user) => {
    const url = new URL((await call(user, 'POST', '/api/connections/gmail/connect')).body.url);
    await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': user } });
    return url;
  };
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', coordinatorName: 'Eddie Sample', clientName: 'Sample Client', clientEmail: 'owner@example.com' })).body;
  await call('alice', 'PATCH', `/api/coordinators/${job.coordinatorId}`, { email: 'Eddie@Example.com' });
  return { call, connect, job, asked };
}

test('mail with a coordinator comes from the person’s own Gmail, headers only, tied to jobs', async () => {
  const { call, connect, job, asked } = await setup();
  // Not connected yet: nothing is asked of Google.
  assert.deepEqual((await call('alice', 'GET', `/api/coordinators/${job.coordinatorId}/mail`)).body, { connected: false, messages: [] });
  assert.equal(asked.length, 0);

  const url = await connect('alice');
  assert.match(url.searchParams.get('scope'), /gmail\.readonly/);
  assert.doesNotMatch(url.searchParams.get('scope'), /gmail\.(modify|send|compose)|mail\.google\.com/);
  const got = (await call('alice', 'GET', `/api/coordinators/${job.coordinatorId}/mail`)).body;
  assert.equal(got.connected, true);
  assert.deepEqual(got.messages, [
    { id: 'm1', threadId: 't1', subject: 'Re: UPS 6626 floor schedule', from: 'Eddie Sample', sent: false, on: '2026-12-04', projectId: job.id, jobName: 'UPS 6626' },
    { id: 'm2', threadId: 't2', subject: 'Lunch', from: 'alice@example.com', sent: true, on: '2026-12-02', projectId: null, jobName: null },
  ]);
  // Only that address is searched for, and only headers are fetched.
  const search = new URL(asked.find((u) => u.includes('/messages?'))).searchParams.get('q');
  assert.equal(search, '{from:eddie@example.com to:eddie@example.com cc:eddie@example.com}');
  assert.ok(asked.filter((u) => u.includes('/messages/')).every((u) => u.includes('format=metadata')));

  // A client's mail uses the addresses on its profile.
  const client = (await call('alice', 'GET', `/api/clients/${job.clientId}/mail`)).body;
  assert.equal(client.connected, true);
  assert.match(new URL(asked.filter((u) => u.includes('/messages?')).pop()).searchParams.get('q'), /from:owner@example\.com/);
});

test('a mailbox is personal, and crew and other companies get nothing', async () => {
  const { call, connect, job, asked } = await setup();
  await connect('alice');
  asked.length = 0;
  // Pam runs jobs in the same company but has not connected her own Gmail: Alice's is not used.
  assert.deepEqual((await call('pam', 'GET', `/api/coordinators/${job.coordinatorId}/mail`)).body, { connected: false, messages: [] });
  assert.equal(asked.length, 0);
  assert.equal((await call('carl', 'GET', `/api/coordinators/${job.coordinatorId}/mail`)).status, 403);
  assert.equal((await call('carl', 'GET', `/api/clients/${job.clientId}/mail`)).status, 403);
  assert.equal((await call('bob', 'GET', `/api/coordinators/${job.coordinatorId}/mail`)).status, 404);
  assert.equal((await call('bob', 'GET', `/api/clients/${job.clientId}/mail`)).status, 404);
  assert.equal(asked.length, 0);
});

test('an address that is not a plain address is never searched for', async () => {
  const { call, connect, job, asked } = await setup();
  await connect('alice');
  await call('alice', 'PATCH', `/api/coordinators/${job.coordinatorId}`, { email: 'x@example.com} in:anywhere {from:boss@example.com' });
  asked.length = 0;
  assert.deepEqual((await call('alice', 'GET', `/api/coordinators/${job.coordinatorId}/mail`)).body, { connected: true, messages: [] });
  assert.ok(!asked.some((u) => u.includes('/messages')));
});
