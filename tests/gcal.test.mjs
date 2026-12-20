// tests/gcal.test.mjs
// Google Calendar, both ways (src/services/gcal.js, provider 'gcal', migration 0072), against a stand-in Google:
// connecting (personal, both permissions needed), the Tectura calendar made once, dated steps written under their
// own ids and kept in line (moved, done, deleted), the person's own events shown for the week, and nothing for
// people who did not connect. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { eventId } from '../src/services/gcal.js';
import { pacificToday } from '../src/services/invoices.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const plus = (n) => { const d = new Date(`${pacificToday()}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** A stand-in Google Calendar: calendars by id, each a Map of events; records what was asked. */
function fakeGoogle({ scope = 'openid email https://www.googleapis.com/auth/calendar.app.created https://www.googleapis.com/auth/calendar.events.readonly' } = {}) {
  const g = { calendars: new Map([['primary', new Map()]]), made: 0, writes: 0 };
  g.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
    if (u.host === 'oauth2.googleapis.com') return json({ access_token: 'a', refresh_token: 'r', scope });
    if (u.pathname.includes('userinfo')) return json({ email: 'alice@example.com' });
    const path = u.pathname.replace('/calendar/v3', '');
    if (path === '/calendars' && init.method === 'POST') { g.made += 1; const id = `tectura${g.made}@group.calendar.google.com`; g.calendars.set(id, new Map()); return json({ id }); }
    const m = path.match(/^\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    if (!m) return json({}, 404);
    const cal = g.calendars.get(decodeURIComponent(m[1]));
    if (!cal) return json({}, 404);
    const body = init.body ? JSON.parse(init.body) : null;
    if (!init.method || init.method === 'GET') return json({ items: [...cal.values()] });
    g.writes += 1;
    if (init.method === 'POST') { if (cal.has(body.id)) return json({}, 409); cal.set(body.id, body); return json(body); }
    if (init.method === 'PUT') { cal.set(decodeURIComponent(m[2]), body); return json(body); }
    if (init.method === 'DELETE') { cal.delete(decodeURIComponent(m[2])); return json(null, 204); }
    return json({}, 405);
  };
  g.tectura = () => [...g.calendars.entries()].find(([id]) => id !== 'primary')?.[1];
  return g;
}

async function setup(opts) {
  const g = fakeGoogle(opts);
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, g.fetch);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') }, { connectors });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const connect = async (user) => {
    const res = await call(user, 'POST', '/api/connections/gcal/connect');
    if (res.status !== 200) return res;
    const url = new URL(res.body.url);
    const back = await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': user } });
    return { url, back: back.headers.get('location') };
  };
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', address: '1 Main St', city: 'Yuma', state: 'AZ' })).body;
  return { g, db, call, connect, job };
}

test('Google Calendar: job steps go to a Tectura calendar and stay in line; own events show for the week', async () => {
  const { g, call, connect, job } = await setup();
  // Not connected: no events, nothing asked of Google.
  assert.deepEqual((await call('alice', 'GET', `/api/calendar/google?from=${plus(0)}&to=${plus(6)}`)).body, { connected: false, events: [] });
  const t1 = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Pour slab', dueDate: plus(2), dueTime: '07:00' })).body;
  const t2 = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Inspection', dueDate: plus(3), dueTime: '09:30' })).body;
  await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'No date yet' });

  const { url, back } = await connect('alice');
  assert.match(url.searchParams.get('scope'), /calendar\.app\.created/);
  assert.match(url.searchParams.get('scope'), /calendar\.events\.readonly/);
  assert.equal(back, '/#/settings/connections/gcal');
  const listed = (await call('alice', 'GET', '/api/connections')).body.find((c) => c.provider === 'gcal');
  assert.deepEqual([listed.connected, listed.personal, listed.accountLabel], [true, true, 'alice@example.com']);

  // The person's own events for the week, and the first sync (done after the answer; at once in tests).
  g.calendars.get('primary').set('e1', { id: 'e1', summary: 'Dentist', start: { dateTime: `${plus(1)}T14:00:00-08:00` } });
  g.calendars.get('primary').set('e2', { id: 'e2', summary: 'Vacation', start: { date: plus(4) }, end: { date: plus(6) } });
  g.calendars.get('primary').set('e3', { id: 'e3', summary: 'Gone', status: 'cancelled', start: { date: plus(1) }, end: { date: plus(2) } });
  const week = (await call('alice', 'GET', `/api/calendar/google?from=${plus(0)}&to=${plus(6)}`)).body;
  assert.equal(week.connected, true);
  assert.deepEqual(week.events.map((e) => [e.title, e.date, e.time]), [['Dentist', plus(1), '14:00'], ['Vacation', plus(4), null], ['Vacation', plus(5), null]]);
  assert.equal(g.made, 1, 'one Tectura calendar made');
  const cal = g.tectura();
  assert.deepEqual([...cal.keys()].sort(), [eventId(t1.id), eventId(t2.id)].sort(), 'dated steps only, under their own ids');
  const slab = cal.get(eventId(t1.id));
  assert.deepEqual([slab.summary, slab.start.dateTime, slab.end.dateTime, slab.location], ['Pour slab · UPS 6626', `${plus(2)}T07:00:00`, `${plus(2)}T08:00:00`, '1 Main St, Yuma, AZ']);
  assert.match(slab.description, new RegExp(`/#/jobs/${job.id}$`));
  assert.deepEqual(cal.get(eventId(t2.id)).start, { dateTime: `${plus(3)}T09:30:00`, timeZone: 'America/Los_Angeles' });
  assert.ok(!g.calendars.get('primary').has(eventId(t1.id)), 'nothing written to the main calendar');

  // Unchanged: nothing written again. Moved, done, deleted: the calendar follows.
  const writes = g.writes;
  await call('alice', 'GET', `/api/calendar/google?from=${plus(0)}&to=${plus(6)}`);
  assert.equal(g.writes, writes, 'an unchanged step is not written again');
  await call('alice', 'PATCH', `/api/tasks/${t1.id}`, { dueDate: plus(5), dueTime: '07:00' });
  assert.equal(cal.get(eventId(t1.id)).start.dateTime, `${plus(5)}T07:00:00`, 'a new date reaches Google');
  await call('alice', 'PATCH', `/api/tasks/${t2.id}`, { isDone: true });
  assert.ok(!cal.has(eventId(t2.id)), 'a done step leaves the calendar');
  await call('alice', 'DELETE', `/api/tasks/${t1.id}`);
  assert.equal(cal.size, 0, 'a deleted step leaves the calendar');

  // The person deletes the Tectura calendar in Google: it is made again at the next sync.
  await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Framing', dueDate: plus(7), dueTime: '08:00' });
  g.calendars.delete([...g.calendars.keys()].find((id) => id !== 'primary'));
  await call('alice', 'GET', `/api/calendar/google?from=${plus(0)}&to=${plus(6)}`);
  assert.equal(g.made, 2);
  assert.equal(g.tectura().size, 1);

  // Personal: another person (and another company) sees nothing of it; a range over two months is refused.
  assert.equal((await call('bob', 'GET', `/api/calendar/google?from=${plus(0)}&to=${plus(6)}`)).body.connected, false);
  assert.equal((await call('alice', 'GET', `/api/calendar/google?from=${plus(0)}&to=${plus(90)}`)).status, 400);
  // Crew cannot connect a calendar (personal connections are for people who run jobs).
  assert.equal((await connect('carl')).status, 403);
  // Disconnected: no more events.
  assert.equal((await call('alice', 'DELETE', '/api/connections/gcal')).status, 204);
  assert.equal((await call('alice', 'GET', `/api/calendar/google?from=${plus(0)}&to=${plus(6)}`)).body.connected, false);
});

test('Google Calendar needs both permissions ticked on Google’s screen', async () => {
  const { connect, call } = await setup({ scope: 'openid email https://www.googleapis.com/auth/calendar.events.readonly' });
  const { back } = await connect('alice');
  assert.equal(back, '/#/settings/connections/failed');
  assert.equal((await call('alice', 'GET', '/api/connections')).body.find((c) => c.provider === 'gcal').connected, false);
});
