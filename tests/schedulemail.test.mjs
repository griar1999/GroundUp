// The construction-schedule e-mail (src/services/schedulemail.js): written from
// the company's template six weeks before a job's construction date, saved as
// a draft in the company's sending mailbox (never sent), once per job, with a
// To Do step due that day.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { runScheduleDrafts, writeSchedule, STEP_TITLE } from '../src/services/schedulemail.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');

test('the template is filled from the job: days counted from the construction date, deliveries from its steps', () => {
  const template = { subject: '{{Job number}} - Construction Schedule - Date {{Start date}}', body: 'Hello Team,\n\nNo VIRA before {{Fixture delivery}}.\nShaw: {{Floor delivery}}\n\n-{{Start}}: Demo. Out of order until {{Start +7}}.\n-{{Start + 1}}: Construction begins.\n\nThank you,\n{{Company}}' };
  const job = { name: 'UPS 6626', jobNumber: '', clientName: 'Sample Franchisee', coordinatorName: 'Eddie Sample', companyName: 'Elite Construction', startDate: '2026-10-26' };
  const out = writeSchedule(template, job, [{ title: 'Fixture Delivery', dueDate: '2026-11-01', dueTime: '12:00' }, { title: 'Permit Set', dueDate: null, dueTime: null }]);
  assert.equal(out.subject, '6626 - Construction Schedule - Date Oct 26th');
  assert.equal(out.text, 'Hello Team,\n\nNo VIRA before Sunday, Nov 1st, 12:00 PM.\nShaw: ______\n\n-Monday, Oct 26th: Demo. Out of order until Monday, Nov 2nd.\n-Tuesday, Oct 27th: Construction begins.\n\nThank you,\nElite Construction');
});

test('six weeks out a draft is saved once, addressed to coordinator, client and client PM; nothing is sent', async () => {
  const mail = { drafts: [], sends: 0 };
  const fakeGoogle = async (url, init) => {
    const u = String(url);
    if (u.includes('/drafts')) { mail.drafts.push(Buffer.from(JSON.parse(init.body).message.raw, 'base64url').toString()); return new Response(JSON.stringify({ id: `d${mail.drafts.length}`, message: { threadId: 't1' } }), { status: 200 }); }
    if (u.includes('/messages/send')) { mail.sends += 1; return new Response('{}', { status: 200 }); }
    if (u.includes('userinfo') || u.includes('/profile')) return new Response(JSON.stringify({ email: 'office@alpha.example', emailAddress: 'office@alpha.example' }), { status: 200 });
    return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify' }), { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, fakeGoogle);
  const { app, call } = testApp(db, { alice: person('alice') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const day = (n) => new Date(Date.parse('2026-09-14T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const today = day(0);
  const ups = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'Sample Franchisee', clientEmail: 'Owner@Client.example', clientPm: 'Pat PM', clientPmEmail: 'pm@client.example', coordinatorName: 'Eddie Sample', startDate: day(42) })).body;
  await call('alice', 'PATCH', `/api/coordinators/${ups.coordinatorId}`, { name: 'Eddie Sample', email: 'eddie@hq.example' });
  await call('alice', 'POST', `/api/projects/${ups.id}/tasks`, { title: 'Floor delivery', dueDate: day(44), dueTime: '09:00' });
  const other = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars - 0004', clientName: 'Sample Franchisee', startDate: day(42) })).body;
  const later = (await call('alice', 'POST', '/api/projects', { name: 'UPS 0693', clientName: 'Sample Franchisee', startDate: day(60) })).body;
  const missed = (await call('alice', 'POST', '/api/projects', { name: 'UPS 1111', clientName: 'Sample Franchisee', startDate: day(20) })).body;
  const steps = async (job) => (await call('alice', 'GET', `/api/projects/${job.id}`)).body.tasks.filter((t) => t.title === STEP_TITLE);

  // No sending mailbox yet: the step still appears, with no draft.
  assert.equal(await runScheduleDrafts({ db, connectors, today }), 0);
  assert.deepEqual((await steps(ups)).map((t) => [t.dueDate, t.dateKind]), [[today, 'due']]);
  await call('alice', 'DELETE', `/api/tasks/${(await steps(ups))[0].id}`);

  // With the company's sending mailbox connected, the draft is written.
  const url = new URL((await call('alice', 'POST', '/api/connections/gmail/connect')).body.url);
  await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': 'alice' } });
  assert.equal((await call('alice', 'PUT', '/api/connections/gmail', { sendForCompany: true, showOnJobs: true, signature: '<b>Alpha Builders</b>' })).status, 204);
  assert.equal(await runScheduleDrafts({ db, connectors, today }), 1);
  assert.equal(mail.drafts.length, 1);
  const raw = mail.drafts[0];
  assert.match(raw, /To: eddie@hq\.example, owner@client\.example, pm@client\.example/i);
  // The subject travels encoded, so a line break in it could never start a new header.
  assert.ok(raw.includes(Buffer.from('6626 - Construction Schedule - Date Oct 26th').toString('base64')), 'the subject names the store and the construction date');
  assert.equal(mail.sends, 0, 'a draft only: nothing is sent');
  assert.equal((await steps(ups)).length, 1);
  assert.equal((await steps(other)).length, 0, 'only UPS jobs');
  assert.equal((await steps(later)).length, 0, 'not before the six-week mark');
  assert.equal((await steps(missed)).length, 0, 'not when the mark passed more than a week ago');

  // The next days do not draft it again; a job a few days past its mark is caught up.
  assert.equal(await runScheduleDrafts({ db, connectors, today: day(1) }), 0);
  assert.equal(await runScheduleDrafts({ db, connectors, today: day(21) }), 1, 'UPS 0693 reaches its mark three days late and is still drafted');
  assert.equal((await steps(later)).length, 1);
  assert.equal(mail.drafts.length, 2);
});
