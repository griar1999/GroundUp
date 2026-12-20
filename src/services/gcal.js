// src/services/gcal.js
// Google Calendar, both ways (owner, 2026-12-21: "Connect google calendar", then "Both ways"). Personal, like Gmail:
// each person connects their own Google Calendar under Settings > Connections (src/services/connections.js, provider
// 'gcal'; migration 0072).
//   * Tectura to Google: the person's dated job steps (the same open, dated steps Jobs > Calendar shows them, read
//     with their own access) are written to a calendar named "Tectura" that Tectura makes in their Google account.
//     Nothing is written to any other calendar of theirs, and Google only lets Tectura touch calendars it made
//     (permission calendar.app.created). Each event carries the step's id (event id "tc" + the step's uuid), so a
//     step is never written twice; a step that is done, undated or moved out of the window leaves the calendar.
//     Changes made to these events in Google are overwritten at the next sync: Tectura is where dates are changed.
//   * Google to Tectura: the person's own events from their main (primary) calendar are read for the week shown on
//     Jobs > Calendar (permission calendar.events.readonly) and shown only to them. Nothing of them is stored.
// When it syncs: when the person opens Jobs > Calendar, after a step's date changes (every connected person in the
// company, after the answer has gone back), and once a day for everyone (src/worker.js scheduled).
// The Tectura calendar's id is kept inside the sealed token blob (connections.token_cipher), never in settings: the
// person's own settings saves replace settings whole.
// Days are Pacific (America/Los_Angeles), as everywhere in Tectura. Routes: GET /api/calendar/google (src/app.js).

import { withSystem, withTenant } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { effectivePermissions } from '../permissions.js';
import { listSchedule } from './projects.js';
import { pacificToday } from './invoices.js';

const ZONE = 'America/Los_Angeles';
// The window kept in Google: 30 days back (recent late steps stay visible) to 400 days ahead.
const BACK_DAYS = 30;
const AHEAD_DAYS = 400;
// Writes per person per run, so one sync stays well inside a Worker's limit of outside calls; the rest follow next time.
const MAX_WRITES = 150;

const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Google event ids allow 0-9 and a-v only; a uuid's hex digits fit, so the step's id is the event's id. */
export const eventId = (stepId) => `tc${String(stepId).replace(/-/g, '').toLowerCase()}`;

/**
 * The person's Google Calendar, ready to use, or null when it is not connected or Google no longer accepts it.
 * Makes the Tectura calendar the first time (and again if the person deleted it in Google: `fresh`).
 */
async function calendarOf({ db, connectors }, ctx, { fresh = false } = {}) {
  const app = connectors.app('gcal');
  if (!app) return null;
  const row = (await withSystem(db, (sys) => sys.query(
    "SELECT id, token_cipher FROM connections WHERE company_id = $1 AND provider = 'gcal' AND user_id = $2 AND token_cipher IS NOT NULL",
    [ctx.companyId, ctx.userId],
  ))).rows[0];
  if (!row) return null;
  let tokens;
  try {
    tokens = await app.refresh(await connectors.open(row.token_cipher));
  } catch (err) {
    if (err instanceof HttpError && err.code === 'connection_failed') return null;
    throw err;
  }
  if (!tokens.calendarId || fresh) {
    tokens = { ...tokens, calendarId: await app.makeCalendar(tokens) };
    // Only the refresh token and the calendar id are worth keeping; the access token lasts an hour.
    const cipher = await connectors.seal({ refreshToken: tokens.refreshToken, calendarId: tokens.calendarId });
    await withSystem(db, (sys) => sys.query('UPDATE connections SET token_cipher = $1, updated_at = now() WHERE id = $2 AND token_cipher IS NOT NULL', [cipher, row.id]));
  }
  return { app, tokens };
}

/** One job step as a Google event: all day, or an hour from its time. The link opens the job in Tectura. */
export function eventFor(step, origin) {
  const where = [step.address, step.city, [step.state, step.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const when = step.dueTime
    ? (() => {
      const [h, m] = step.dueTime.split(':').map(Number);
      // An hour long, never past midnight.
      const end = h >= 23 ? '23:59' : `${String(h + 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      return { start: { dateTime: `${step.dueDate}T${step.dueTime}:00`, timeZone: ZONE }, end: { dateTime: `${step.dueDate}T${end}:00`, timeZone: ZONE } };
    })()
    : { start: { date: step.dueDate }, end: { date: addDays(step.dueDate, 1) } };
  const event = {
    id: eventId(step.id),
    summary: `${step.title} · ${step.projectName}`.slice(0, 300),
    location: where.slice(0, 300) || undefined,
    description: origin ? `${origin}/#/jobs/${step.projectId}` : undefined,
    ...when,
  };
  // A fingerprint of what is shown, kept on the event, so an unchanged step is not written again.
  const mark = JSON.stringify([event.summary, event.location ?? '', event.description ?? '', step.dueDate, step.dueTime ?? '']);
  return { ...event, extendedProperties: { private: { tectura: mark } } };
}

/**
 * Brings the person's Tectura calendar in line with their dated steps. ctx: { companyId, userId, role,
 * permissions, jobScope } from the server's own membership lookup.
 * @returns {{ connected: boolean, written?: number, removed?: number }}
 */
export async function syncSteps(deps, ctx, origin, today = pacificToday()) {
  let cal = await calendarOf(deps, ctx);
  if (!cal) return { connected: false };
  const from = addDays(today, -BACK_DAYS);
  const to = addDays(today, AHEAD_DAYS);
  const steps = (await withTenant(deps.db, ctx, (tx) => listSchedule(tx))).filter((t) => DAY.test(t.dueDate) && t.dueDate >= from && t.dueDate <= to);
  const range = [`${addDays(from, -1)}T00:00:00Z`, `${addDays(to, 2)}T00:00:00Z`];
  let have = await cal.app.listEvents(cal.tokens, cal.tokens.calendarId, ...range);
  if (have === null) {
    // The person deleted the Tectura calendar in Google: it is made again.
    cal = await calendarOf(deps, ctx, { fresh: true });
    have = [];
  }
  const byId = new Map(have.filter((e) => e.status !== 'cancelled').map((e) => [e.id, e]));
  const wanted = new Set();
  let written = 0;
  let removed = 0;
  for (const step of steps) {
    const event = eventFor(step, origin);
    wanted.add(event.id);
    if (byId.get(event.id)?.extendedProperties?.private?.tectura === event.extendedProperties.private.tectura) continue;
    if (written + removed >= MAX_WRITES) continue;
    await cal.app.putEvent(cal.tokens, cal.tokens.calendarId, event);
    written += 1;
  }
  for (const id of byId.keys()) {
    if (wanted.has(id) || written + removed >= MAX_WRITES) continue;
    await cal.app.deleteEvent(cal.tokens, cal.tokens.calendarId, id);
    removed += 1;
  }
  return { connected: true, written, removed };
}

/**
 * The person's own Google events between two Pacific days, for Jobs > Calendar, as
 * [{ id, title, date, time, allDay }]: one row per day an event covers. Read only, never stored.
 * @returns {{ connected: boolean, events: object[] }}
 */
export async function googleEvents(deps, ctx, from, to) {
  if (!DAY.test(from ?? '') || !DAY.test(to ?? '') || to < from || to > addDays(from, 62)) throw new HttpError(400, 'invalid_range', 'Choose up to two months.');
  const cal = await calendarOf(deps, ctx);
  if (!cal) return { connected: false, events: [] };
  const items = await cal.app.listEvents(cal.tokens, 'primary', `${addDays(from, -1)}T00:00:00Z`, `${addDays(to, 2)}T00:00:00Z`) ?? [];
  const events = [];
  for (const e of items) {
    if (e.status === 'cancelled') continue;
    const title = String(e.summary ?? 'Busy').slice(0, 200);
    if (e.start?.date) {
      // All day: Google's end day is the day after the last; a long event is shown on each day of the week asked for.
      for (let d = e.start.date; d < (e.end?.date ?? addDays(e.start.date, 1)) && events.length < 500; d = addDays(d, 1)) {
        if (d >= from && d <= to) events.push({ id: e.id, title, date: d, time: null, allDay: true });
      }
    } else if (e.start?.dateTime) {
      // Asked for in Pacific time, so the dateTime's own day and clock are Pacific.
      const date = e.start.dateTime.slice(0, 10);
      if (date >= from && date <= to) events.push({ id: e.id, title, date, time: e.start.dateTime.slice(11, 16), allDay: false });
    }
  }
  return { connected: true, events };
}

/**
 * Syncs everyone in a company who has connected Google Calendar (after a step's date changed), or every company's
 * (companyId null: the daily run). Each person is synced with their own access. One person's failure does not stop
 * the rest. @returns how many people were synced
 */
export async function syncConnected(deps, companyId, origin) {
  const people = (await withSystem(deps.db, (sys) => sys.query(
    `SELECT c.company_id AS "companyId", c.user_id AS "userId", m.role, m.granted_permissions AS grants, m.job_scope AS "jobScope"
       FROM connections c JOIN memberships m ON m.company_id = c.company_id AND m.user_id = c.user_id AND m.status = 'active'
      WHERE c.provider = 'gcal' AND c.token_cipher IS NOT NULL AND ($1::uuid IS NULL OR c.company_id = $1)`,
    [companyId],
  ))).rows;
  let done = 0;
  for (const p of people) {
    try {
      const ctx = { companyId: p.companyId, userId: p.userId, role: p.role, jobScope: p.jobScope, permissions: effectivePermissions(p.role, p.grants, p.jobScope) };
      if ((await syncSteps(deps, ctx, origin)).connected) done += 1;
    } catch (err) {
      // The kind of failure only: never names, dates or tokens.
      console.error(`Google Calendar sync failed: ${err instanceof HttpError ? `${err.status} ${err.code}` : err?.name ?? 'error'}`);
    }
  }
  return done;
}
