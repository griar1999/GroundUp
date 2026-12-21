// The morning crew check (src/services/crewcheck.js): the routine saves and validates, the text goes once a day in
// the hour after its time only to chosen foremen who take texts, a signed Twilio reply is kept with the names it
// mentions and the foreman's jobs, unsigned or unknown replies are refused, and answers stay inside their company.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createTexter } from '../src/services/sms.js';
import { runCrewChecks, isDue, nextRun, routineOf, namesIn } from '../src/services/crewcheck.js';

const TOKEN = 'twilio-secret';

/** Signs a reply the way Twilio does (see genuineTwilio). */
async function sign(url, params) {
  const data = url + [...params.keys()].sort().map((k) => k + params.get(k)).join('');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(TOKEN), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)))));
}

async function setup() {
  const texts = [];
  const texter = createTexter({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: TOKEN, TWILIO_FROM: '+15550001111' }, async (url, init) => {
    const form = new URLSearchParams(init.body);
    texts.push({ to: form.get('To'), body: form.get('Body') });
    return new Response('{}', { status: 201 });
  });
  const db = await freshDb();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), luis: person('luis', { name: 'Luis Diaz' }), ana: person('ana', { name: 'Ana Ruiz' }) }, { texter, twilioAuthToken: TOKEN });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, mobile] of [['luis', '6615550142'], ['ana', '6615550199']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile, email: `${who}@example.com`, role: 'crew' })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const members = (await call('alice', 'GET', '/api/members')).body;
  const luis = members.find((m) => m.email === 'luis@example.com');
  const ana = members.find((m) => m.email === 'ana@example.com');
  await call('alice', 'PATCH', `/api/members/${luis.id}`, { smsOk: true });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Aspen Heights', clientName: 'Sample Client' })).body;
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: '2026-01-01' });
  await call('alice', 'PUT', `/api/projects/${job.id}/crew/${luis.userId}`);
  texts.length = 0;
  const reply = async (from, body) => {
    const url = 'http://localhost/api/public/sms-in';
    const params = new URLSearchParams({ From: from, Body: body, To: '+15550001111' });
    const res = await app.request('/api/public/sms-in', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': await sign(url, params) }, body: params.toString() });
    return { status: res.status, text: await res.text() };
  };
  return { db, texter, texts, call, app, luis, ana, job, reply };
}

// 2026-12-21 is a Monday. 15:05 UTC is 7:05 AM Pacific.
const monday705 = new Date('2026-12-21T15:05:00Z');

test('the schedule: due in the hour after its time on chosen days, and the next run', () => {
  const r = routineOf({ on: true, days: [1, 2, 3, 4, 5], time: '07:00' });
  assert.equal(isDue(r, monday705), true);
  assert.equal(isDue(r, new Date('2026-12-21T14:55:00Z')), false); // 6:55
  assert.equal(isDue(r, new Date('2026-12-21T16:05:00Z')), false); // 8:05, too late
  assert.equal(isDue(r, new Date('2026-12-26T15:05:00Z')), false); // Saturday
  assert.equal(isDue({ ...r, on: false }, monday705), false);
  assert.deepEqual(nextRun(r, new Date('2026-12-21T14:00:00Z')), { day: '2026-12-21', time: '07:00' });
  assert.deepEqual(nextRun(r, monday705), { day: '2026-12-22', time: '07:00' });
  assert.deepEqual(nextRun(r, new Date('2026-12-25T18:00:00Z')), { day: '2026-12-28', time: '07:00' }); // Friday afternoon -> Monday
  assert.equal(nextRun({ ...r, on: false }, monday705), null);
});

test('names in a reply: full names, unique first names, accents, and "I" for the foreman', () => {
  const people = [{ id: 'a', name: 'Ana Ruiz' }, { id: 'l', name: 'Luis Diaz' }, { id: 'm1', name: 'Marco Polo' }, { id: 'm2', name: 'Marco Lopez' }, { id: 'n', name: 'Andrés Soto' }];
  assert.deepEqual(namesIn('Ana and I, Marco Lopez, andres', people, 'l').sort(), ['a', 'l', 'm2', 'n']);
  // "Marco" alone is two people: neither is guessed.
  assert.deepEqual(namesIn('Marco here', people, 'x'), []);
});

test('the routine saves, checks its parts and is for settings managers only', async () => {
  const { call, luis } = await setup();
  const first = (await call('alice', 'GET', '/api/crew-check')).body;
  assert.equal(first.routine.on, false);
  assert.deepEqual(first.routine.days, [1, 2, 3, 4, 5]);
  assert.equal(first.routine.time, '07:00');
  assert.equal(first.available, true);
  assert.equal(first.replies, true);
  assert.ok(first.people.some((p) => p.userId === luis.userId && p.hasMobile && p.smsOk));
  const saved = (await call('alice', 'PUT', '/api/crew-check', { on: true, to: [luis.userId, '00000000-0000-4000-8000-000000000000'], time: '06:30' })).body;
  assert.equal(saved.routine.on, true);
  assert.deepEqual(saved.routine.to, [luis.userId]);
  assert.ok(saved.nextRun);
  for (const bad of [{ time: '25:00' }, { days: [0] }, { question: '' }, { on: 'yes' }, { to: ['x'] }]) assert.equal((await call('alice', 'PUT', '/api/crew-check', bad)).status, 400);
  assert.equal((await call('luis', 'GET', '/api/crew-check')).status, 403);
  assert.equal((await call('bob', 'GET', '/api/crew-check')).body.routine.on, false);
});

test('the check goes once a day to chosen foremen who take texts, naming their jobs; replies are kept', async () => {
  const { db, texter, texts, call, luis, ana, job, reply } = await setup();
  await call('alice', 'PUT', '/api/crew-check', { on: true, to: [luis.userId, ana.userId] });
  assert.equal(await runCrewChecks({ db, texter, now: monday705 }), 1); // Ana's texts are off
  assert.equal(texts.length, 1);
  assert.equal(texts[0].to, '+16615550142');
  assert.equal(texts[0].body, 'Alpha Builders: Good morning. Which crew members are on site today? Reply with their names. Job: Aspen Heights.');
  // The cron runs again 15 minutes later: nothing more.
  assert.equal(await runCrewChecks({ db, texter, now: new Date('2026-12-21T15:20:00Z') }), 0);

  // Luis answers. Twilio's signature is checked; the reply is filed on today's jobs with the names in it.
  const answered = await reply('+16615550142', 'Ana and I. 8 hrs, no delays');
  assert.equal(answered.status, 200);
  assert.match(answered.text, /<Message>Got it, thanks\.<\/Message>/);
  const got = (await call('alice', 'GET', '/api/crew-check')).body;
  assert.equal(got.answers.length, 1);
  assert.equal(got.answers[0].body, 'Ana and I. 8 hrs, no delays');
  assert.deepEqual(got.answers[0].onSite, ['Ana Ruiz', 'Luis Diaz']);
  assert.deepEqual(got.answers[0].jobs.map((j) => j.name), ['Aspen Heights']);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/crew-answers`)).body.length, 1);
  assert.equal((await call('bob', 'GET', '/api/crew-check')).body.answers.length, 0);

  // STOP is Twilio's; a number that was never sent a check is ignored; an unsigned post is refused.
  assert.match((await reply('+16615550142', 'STOP')).text, /<Response\/>/);
  assert.match((await reply('+16615550199', 'Here')).text, /<Response\/>/);
  assert.equal((await call('alice', 'GET', '/api/crew-check')).body.answers.length, 1);
  const forged = await (await setup()).app.request('/api/public/sms-in', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'nope' }, body: 'From=%2B16615550142&Body=hi' });
  assert.equal(forged.status, 401);
});
