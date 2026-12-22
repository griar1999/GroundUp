// tests/calendar.test.mjs
// The calendar (src/services/calendar.js, migration 0075): every dated thing in one list with who-sees-what kept
// (money only for money people, "just me" events only for their owner, other companies never), adding, changing
// and removing events with a job attached, reminders on any item, and the 15-minute reminder run (text, e-mail,
// Home; once per date, again when the date moves). Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { runReminders, pacificInstant } from '../src/services/calendar.js';

const MARCH = 'from=2027-03-01&to=2027-03-31';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), luis: person('luis', { name: 'Luis Diaz' }) });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '6615550142', email: 'luis@example.com', role: 'crew' })).body;
  await call('luis', 'POST', '/api/invitations/accept', { token: inv.token });
  const luis = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'luis@example.com');
  await call('alice', 'PATCH', `/api/members/${luis.id}`, { smsOk: true });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Aspen Heights', address: '9 Oak Rd', city: 'Fresno' })).body;
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: '2027-03-02' });
  return { db, call, job, luis };
}

test('Calendar: every date in one list, events with a job, and who sees what', async () => {
  const { call, job } = await setup();
  const step = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Pour slab', dueDate: '2027-03-04', dueTime: '07:00' })).body;

  // Alice's own event (just her), and a company event attached to the job.
  const mine = await call('alice', 'POST', '/api/calendar/events', { title: 'Dentist', startsOn: '2027-03-05', startTime: '14:00', endTime: '15:00', visibility: 'me' });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  const meeting = (await call('alice', 'POST', '/api/calendar/events', {
    title: 'Owner walk', startsOn: '2027-03-06', allDay: true, projectId: job.id, visibility: 'company', notes: 'Bring plans',
    reminders: [{ minutesBefore: 1440, channels: ['app', 'google'] }],
  })).body;
  assert.deepEqual([meeting.kind, meeting.sub, meeting.allDay, meeting.reminders?.length], ['event', 'Aspen Heights', true, undefined]);

  const alice = (await call('alice', 'GET', `/api/calendar?${MARCH}`)).body;
  assert.deepEqual(alice.map((i) => [i.kind, i.title, i.date]), [
    ['job_start', 'Job starts', '2027-03-02'],
    ['step', 'Pour slab', '2027-03-04'],
    ['event', 'Dentist', '2027-03-05'],
    ['event', 'Owner walk', '2027-03-06'],
  ]);
  assert.equal(alice.find((i) => i.key === `step:${step.id}`).href, `#/jobs/${job.id}`);
  assert.deepEqual(alice.find((i) => i.title === 'Owner walk').reminders.map((r) => [r.minutesBefore, r.channels]), [[1440, ['app', 'google']]]);

  // Luis (crew) sees the company event but not Alice's own, cannot change it, and never sees her reminders.
  const luis = (await call('luis', 'GET', `/api/calendar?${MARCH}`)).body;
  assert.deepEqual(luis.filter((i) => i.kind === 'event').map((i) => [i.title, i.editable, i.reminders.length]), [['Owner walk', false, 0]]);
  assert.equal((await call('luis', 'PATCH', `/api/calendar/events/${meeting.id}`, { title: 'Hijack', startsOn: '2027-03-06', allDay: true })).status, 404);
  assert.equal((await call('luis', 'DELETE', `/api/calendar/events/${meeting.id}`)).status, 404);
  // Another company sees nothing at all.
  assert.deepEqual((await call('bob', 'GET', `/api/calendar?${MARCH}`)).body, []);

  // Alice moves her event to a two-day span, then removes it.
  const moved = (await call('alice', 'PATCH', `/api/calendar/events/${mine.body.id}`, { title: 'Dentist', startsOn: '2027-03-08', endsOn: '2027-03-09', startTime: '09:00', endTime: '10:00' })).body;
  assert.deepEqual([moved.date, moved.endDate, moved.time, moved.endTime], ['2027-03-08', '2027-03-09', '09:00', '10:00']);
  assert.equal((await call('alice', 'DELETE', `/api/calendar/events/${mine.body.id}`)).status, 204);
  assert.ok(!(await call('alice', 'GET', `/api/calendar?${MARCH}`)).body.some((i) => i.title === 'Dentist'));

  // Bad input is refused plainly.
  assert.equal((await call('alice', 'POST', '/api/calendar/events', { title: '', startsOn: '2027-03-01', allDay: true })).status, 400);
  assert.equal((await call('alice', 'POST', '/api/calendar/events', { title: 'X', startsOn: '2027-03-01', startTime: '10:00', endTime: '09:00' })).status, 400);
  assert.equal((await call('alice', 'POST', '/api/calendar/events', { title: 'X', startsOn: '2027-03-01' })).status, 400, 'a time, or all day');
  assert.equal((await call('alice', 'GET', '/api/calendar?from=2027-01-01&to=2028-06-01')).status, 400, 'up to a year');
});

test('Calendar: money dates reach money people only', async () => {
  const { call, job } = await setup();
  const sub = (await call('alice', 'POST', '/api/subs', { name: 'Sparky Electric', trades: ['Electrical'], coiExpires: '2027-03-20' })).body;
  const alice = (await call('alice', 'GET', `/api/calendar?${MARCH}`)).body;
  assert.deepEqual(alice.filter((i) => i.kind === 'coi').map((i) => [i.title, i.date, i.href]), [['Sparky Electric insurance expires', '2027-03-20', `#/subs/${sub.id}`]]);
  const luis = (await call('luis', 'GET', `/api/calendar?${MARCH}`)).body;
  assert.ok(!luis.some((i) => i.kind === 'coi'), 'crew never see money or sub dates');
  // Nor can they set a reminder on one.
  assert.equal((await call('luis', 'PUT', '/api/calendar/reminders', { key: `coi:${sub.id}`, reminders: [{ minutesBefore: 0, channels: ['app'] }] })).status, 404);
  assert.ok(job.id);
});

test('Calendar reminders: sent once by text, e-mail and onto Home, and again when the date moves', async () => {
  const { db, call, job } = await setup();
  const texts = [];
  const mails = [];
  const texter = { configured: true, send: async (to, body) => { texts.push({ to, body }); return { ok: true }; } };
  const mailer = { configured: true, send: async (m) => { mails.push(m); return true; } };

  // Luis puts a reminder on a job step an hour before (text + Home), Alice one on her own event (e-mail).
  const step = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Pour slab', dueDate: '2027-03-10', dueTime: '14:00' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/crew/${(await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'luis@example.com').userId}`);
  const set = await call('luis', 'PUT', '/api/calendar/reminders', { key: `step:${step.id}`, reminders: [{ minutesBefore: 60, channels: ['text', 'app'] }] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  await call('alice', 'POST', '/api/calendar/events', { title: 'Bank', startsOn: '2027-03-12', allDay: true, reminders: [{ minutesBefore: 0, channels: ['email'] }] });

  // 2:00 PM Pacific on Mar 10 2027 is 22:00 UTC (standard time).
  assert.equal(pacificInstant('2027-03-10', '14:00').toISOString(), '2027-03-10T22:00:00.000Z');
  assert.equal(pacificInstant('2027-07-10', '14:00').toISOString(), '2027-07-10T21:00:00.000Z', 'daylight time');
  assert.equal(await runReminders({ db, texter, mailer, now: new Date('2027-03-10T20:55:00Z') }), 0, 'not yet');
  assert.equal(await runReminders({ db, texter, mailer, origin: 'https://app.example.com', now: new Date('2027-03-10T21:05:00Z') }), 1);
  assert.equal(texts.length, 1);
  assert.equal(texts[0].to, '+16615550142');
  assert.match(texts[0].body, /^Alpha Builders: Reminder: Pour slab \(Aspen Heights\), Wed, Mar 10 at 2:00 PM/);
  assert.equal(await runReminders({ db, texter, mailer, now: new Date('2027-03-10T21:20:00Z') }), 0, 'never twice');

  // On Luis's Home until he closes it.
  const home = (await call('luis', 'GET', '/api/reminders')).body;
  assert.deepEqual(home.map((r) => r.item.title), ['Pour slab']);
  assert.deepEqual((await call('alice', 'GET', '/api/reminders')).body, [], 'one person’s reminders only');
  await call('luis', 'POST', `/api/reminders/${home[0].id}/dismiss`);
  assert.deepEqual((await call('luis', 'GET', '/api/reminders')).body, []);

  // The step moves a day: the reminder goes again for the new date.
  await call('alice', 'PATCH', `/api/tasks/${step.id}`, { dueDate: '2027-03-11', dueTime: '14:00' });
  assert.equal(await runReminders({ db, texter, mailer, now: new Date('2027-03-11T21:05:00Z') }), 1);
  assert.equal(texts.length, 2);

  // Alice's all-day event: at 9:00 AM Pacific, by e-mail.
  assert.equal(await runReminders({ db, texter, mailer, origin: 'https://app.example.com', now: new Date('2027-03-12T17:01:00Z') }), 1);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, 'Reminder: Bank');
  assert.match(mails[0].text, /Fri, Mar 12/);
});
