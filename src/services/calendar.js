// src/services/calendar.js
// The calendar: every date in Tectura in one place, the calendar's own events, and reminders (owner, 2026-12-21:
// "anything with a date within Tectura in the calendar, with reminder, and ability to add events, reminders, and
// attach jobs"). Serves Jobs > Calendar and the Reminders card on Home (public/app.js) through GET /api/calendar,
// /api/calendar/events, /api/calendar/reminders and /api/reminders (src/app.js); gcal.js copies the same items to
// each person's Tectura calendar in Google; runReminders is called by the 15-minute cron (src/worker.js).
// Reads project_tasks, projects, invoices, project_payments, subcontract_payments, subcontract_changes,
// subcontracts, subs, bid_packages, estimates, rfis, submittals; reads and writes calendar_events and
// calendar_reminders (db/migrations/0075_calendar.sql).
//
// Rules:
//   * Who sees what is the database's job: everything is read with the person's own access (row-level security), so
//     money items reach only money people and assigned-only people see only their jobs. Money kinds are also skipped
//     outright without financials.view, so no query is wasted.
//   * Days and times are Pacific wall-clock (America/Los_Angeles), as everywhere in Tectura. Timestamps (bid due,
//     walkthrough) are turned into Pacific day and time here.
//   * Past money records (checks, receipts, costs) are not calendar items: only what is due, was paid to a sub, or was
//     changed on a subcontract. Done steps, paid invoices, answered RFIs, decided submittals and awarded bids leave.
//   * A reminder counts back from the item's time; an all-day item's time is 9:00 AM. It is sent once for each moment
//     the item is at (fired_for), and not at all once the item is more than half a day past.

import { withSystem, withTenant } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { effectivePermissions } from '../permissions.js';
import { e164 } from './sms.js';

export const ZONE = 'America/Los_Angeles';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const ALL_DAY_AT = '09:00';
// google: an alert on the item's copy in the person's Google calendar (gcal.js), shown by their phone.
const CHANNELS = ['text', 'email', 'app', 'google'];
const MAX_REMINDERS = 5;
const invalid = (message) => new HttpError(400, 'invalid_calendar', message);
const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const pDay = (col) => `to_char(${col} AT TIME ZONE '${ZONE}', 'YYYY-MM-DD')`;
const pTime = (col) => `to_char(${col} AT TIME ZONE '${ZONE}', 'HH24:MI')`;

/**
 * Every kind of calendar item: what it is called, whether it needs money access, and the query for it. Each query
 * takes $1 first day, $2 last day, $3 one item's id or null, and returns id, title, sub, date, "endDate", time,
 * "endTime", "projectId", href, plus anything extra the screen uses. code: the two letters in its Google event id
 * (Google allows only 0-9 and a-v there; a job step has none, so its id is the one gcal.js always used).
 */
export const KINDS = {
  event: { label: 'Event', code: 'ev', sql: `
    SELECT e.id, e.title, COALESCE(p.name, '') AS sub, to_char(e.starts_on, 'YYYY-MM-DD') AS date, to_char(e.ends_on, 'YYYY-MM-DD') AS "endDate",
           to_char(e.start_time, 'HH24:MI') AS time, to_char(e.end_time, 'HH24:MI') AS "endTime", e.project_id AS "projectId",
           NULL::text AS href, e.location, e.notes, e.visibility, e.created_by = app_user_id() AS mine,
           (e.created_by = app_user_id() OR (e.visibility = 'company' AND app_can('projects.edit'))) AS editable
      FROM calendar_events e LEFT JOIN projects p ON p.id = e.project_id
     WHERE e.starts_on <= $2 AND e.ends_on >= $1 AND ($3::uuid IS NULL OR e.id = $3)` },
  step: { label: 'Job step', code: '', sql: `
    SELECT t.id, t.title, p.name AS sub, to_char(t.due_date, 'YYYY-MM-DD') AS date, NULL AS "endDate", to_char(t.due_time, 'HH24:MI') AS time,
           NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id AS href,
           concat_ws(', ', NULLIF(p.address, ''), NULLIF(p.city, ''), NULLIF(concat_ws(' ', NULLIF(p.state, ''), NULLIF(p.zip, '')), '')) AS location
      FROM project_tasks t JOIN projects p ON p.id = t.project_id
     WHERE NOT t.is_done AND t.date_kind = 'due' AND p.archived_at IS NULL AND t.due_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR t.id = $3)` },
  job_start: { label: 'Job start', code: 'js', sql: `
    SELECT p.id, 'Job starts' AS title, p.name AS sub, to_char(p.start_date, 'YYYY-MM-DD') AS date, NULL AS "endDate", NULL AS time, NULL AS "endTime",
           p.id AS "projectId", '#/jobs/' || p.id AS href
      FROM projects p WHERE p.archived_at IS NULL AND p.start_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR p.id = $3)` },
  job_end: { label: 'Job end', code: 'je', sql: `
    SELECT p.id, 'Job ends' AS title, p.name AS sub, to_char(p.end_date, 'YYYY-MM-DD') AS date, NULL AS "endDate", NULL AS time, NULL AS "endTime",
           p.id AS "projectId", '#/jobs/' || p.id AS href
      FROM projects p WHERE p.archived_at IS NULL AND p.end_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR p.id = $3)` },
  invoice: { label: 'Invoice due', code: 'in', money: true, sql: `
    SELECT i.id, 'Invoice #' || i.number || ' due' AS title, p.name AS sub, to_char(i.due_on, 'YYYY-MM-DD') AS date, NULL AS "endDate", NULL AS time,
           NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id AS href
      FROM invoices i JOIN projects p ON p.id = i.project_id LEFT JOIN project_payments pp ON pp.id = i.payment_id
     WHERE i.status = 'sent' AND i.due_on BETWEEN $1 AND $2 AND (pp.id IS NULL OR pp.paid_cents < pp.amount_cents) AND ($3::uuid IS NULL OR i.id = $3)` },
  sub_payment: { label: 'Sub payment', code: 'sp', money: true, sql: `
    SELECT y.id, 'Paid ' || s.name || ' ' || to_char(y.amount_cents / 100.0, 'FM$999,999,990.00') AS title, p.name AS sub,
           to_char(y.paid_on, 'YYYY-MM-DD') AS date, NULL AS "endDate", NULL AS time, NULL AS "endTime", p.id AS "projectId",
           '#/jobs/' || p.id || '/subs/' || c.id AS href
      FROM subcontract_payments y JOIN subcontracts c ON c.id = y.subcontract_id JOIN subs s ON s.id = c.sub_id JOIN projects p ON p.id = c.project_id
     WHERE y.paid_on BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR y.id = $3)` },
  sub_change: { label: 'Sub change order', code: 'sc', money: true, sql: `
    SELECT x.id, 'Change order: ' || x.title AS title, s.name || ' · ' || p.name AS sub, to_char(x.change_date, 'YYYY-MM-DD') AS date,
           NULL AS "endDate", NULL AS time, NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id || '/subs/' || c.id AS href
      FROM subcontract_changes x JOIN subcontracts c ON c.id = x.subcontract_id JOIN subs s ON s.id = c.sub_id JOIN projects p ON p.id = c.project_id
     WHERE x.change_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR x.id = $3)` },
  bid_due: { label: 'Bids due', code: 'bd', money: true, sql: `
    SELECT b.id, b.trade || ' bids due' AS title, p.name AS sub, ${pDay('b.due_at')} AS date, NULL AS "endDate", ${pTime('b.due_at')} AS time,
           NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id AS href
      FROM bid_packages b JOIN projects p ON p.id = b.project_id
     WHERE b.status = 'open' AND b.due_at IS NOT NULL AND ${pDay('b.due_at')} BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR b.id = $3)` },
  walkthrough: { label: 'Walkthrough', code: 'wt', money: true, sql: `
    SELECT b.id, b.trade || ' walkthrough' AS title, p.name AS sub, ${pDay('b.walkthrough_at')} AS date, NULL AS "endDate",
           ${pTime('b.walkthrough_at')} AS time, NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id AS href,
           concat_ws(', ', NULLIF(p.address, ''), NULLIF(p.city, '')) AS location
      FROM bid_packages b JOIN projects p ON p.id = b.project_id
     WHERE b.status = 'open' AND b.walkthrough_at IS NOT NULL AND ${pDay('b.walkthrough_at')} BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR b.id = $3)` },
  estimate: { label: 'Estimate due', code: 'es', sql: `
    SELECT e.id, 'Estimate due' AS title, p.name AS sub, to_char(e.due_date, 'YYYY-MM-DD') AS date, NULL AS "endDate", NULL AS time,
           NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id AS href
      FROM estimates e JOIN projects p ON p.id = e.project_id
     WHERE e.approved_at IS NULL AND p.archived_at IS NULL AND e.due_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR e.id = $3)` },
  rfi: { label: 'RFI due', code: 'rf', sql: `
    SELECT r.id, 'RFI #' || r.number || ': ' || r.subject AS title, p.name AS sub, to_char(r.due_on, 'YYYY-MM-DD') AS date, NULL AS "endDate",
           NULL AS time, NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id AS href
      FROM rfis r JOIN projects p ON p.id = r.project_id
     WHERE r.status = 'open' AND r.due_on BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR r.id = $3)` },
  submittal: { label: 'Submittal due', code: 'su', sql: `
    SELECT s.id, 'Submittal #' || s.number || ': ' || s.title AS title, p.name AS sub, to_char(s.due_on, 'YYYY-MM-DD') AS date, NULL AS "endDate",
           NULL AS time, NULL AS "endTime", p.id AS "projectId", '#/jobs/' || p.id AS href
      FROM submittals s JOIN projects p ON p.id = s.project_id
     WHERE s.status NOT IN ('approved', 'approved_as_noted', 'rejected') AND s.due_on BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR s.id = $3)` },
  coi: { label: 'Insurance expires', code: 'co', money: true, sql: `
    SELECT s.id, s.name || ' insurance expires' AS title, 'Certificate of insurance' AS sub, to_char(s.coi_expires, 'YYYY-MM-DD') AS date,
           NULL AS "endDate", NULL AS time, NULL AS "endTime", NULL::uuid AS "projectId", '#/subs/' || s.id AS href
      FROM subs s WHERE NOT s.archived AND s.coi_expires BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR s.id = $3)` },
};

const keyOf = (kind, id) => `${kind}:${id}`;
const splitKey = (key) => {
  const [kind, id] = String(key ?? '').split(':');
  if (!KINDS[kind] || !UUID.test(id ?? '')) throw invalid('That calendar item does not exist.');
  return { kind, id };
};

/** Checks a period: two Pacific days, up to a year and a few days apart (the Year view). */
function cleanRange(from, to) {
  if (!DAY.test(from ?? '') || !DAY.test(to ?? '') || to < from || to > addDays(from, 372)) throw invalid('Choose up to a year.');
  return [from, to];
}

/** Shapes one row from KINDS into a calendar item. */
function shape(kind, row, today) {
  return {
    key: keyOf(kind, row.id),
    kind,
    label: KINDS[kind].label,
    ...row,
    allDay: !row.time,
    late: kind === 'step' || kind === 'invoice' || kind === 'rfi' || kind === 'submittal' || kind === 'estimate' ? row.date < today : false,
  };
}

/**
 * Every calendar item the person may see between two Pacific days, each with that person's reminders. tx is their
 * own (row-level security on). kinds: limit to some kinds (Google sync and tests).
 */
export async function calendarItems(tx, ctx, from, to, { today, kinds = Object.keys(KINDS) } = {}) {
  [from, to] = cleanRange(from, to);
  const money = (ctx.permissions ?? []).includes('financials.view');
  const out = [];
  for (const kind of kinds) {
    if (KINDS[kind].money && !money) continue;
    const rows = (await tx.query(KINDS[kind].sql, [from, to, null])).rows;
    for (const row of rows) out.push(shape(kind, row, today ?? from));
  }
  const reminders = (await tx.query(
    'SELECT id, item_key AS "itemKey", minutes_before AS "minutesBefore", channels FROM calendar_reminders WHERE user_id = app_user_id() ORDER BY minutes_before',
  )).rows;
  const byKey = new Map();
  for (const r of reminders) byKey.set(r.itemKey, [...(byKey.get(r.itemKey) ?? []), { id: r.id, minutesBefore: r.minutesBefore, channels: r.channels }]);
  for (const item of out) item.reminders = byKey.get(item.key) ?? [];
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.time ?? '') < (b.time ?? '') ? -1 : (a.time ?? '') > (b.time ?? '') ? 1 : 0));
}

/** One item by key, read with the given access (the person's own, or the system's for the reminder cron). */
async function itemByKey(q, key) {
  const { kind, id } = splitKey(key);
  const row = (await q.query(KINDS[kind].sql, ['1900-01-01', '2999-12-31', id])).rows[0];
  return row ? shape(kind, row, '1900-01-01') : null;
}

/** Checks an event's fields; returns the columns to save. */
function cleanEvent(input = {}) {
  const title = String(input.title ?? '').trim().slice(0, 200);
  if (!title) throw invalid('Give the event a title.');
  const startsOn = String(input.startsOn ?? '');
  const endsOn = String(input.endsOn || startsOn);
  if (!DAY.test(startsOn) || !DAY.test(endsOn)) throw invalid('Choose the day.');
  if (endsOn < startsOn) throw invalid('The event ends before it starts.');
  if (endsOn > addDays(startsOn, 366)) throw invalid('An event can last up to a year.');
  const allDay = input.allDay === true;
  const startTime = allDay ? null : String(input.startTime ?? '');
  const endTime = allDay || !input.endTime ? null : String(input.endTime);
  if (!allDay && !CLOCK.test(startTime)) throw invalid('Choose a start time, or make it all day.');
  if (endTime && !CLOCK.test(endTime)) throw invalid('Choose an end time.');
  if (endTime && endsOn === startsOn && endTime <= startTime) throw invalid('The event ends before it starts.');
  const visibility = input.visibility === 'company' ? 'company' : 'me';
  const projectId = input.projectId ? String(input.projectId) : null;
  if (projectId && !UUID.test(projectId)) throw invalid('That job does not exist.');
  return {
    title, starts_on: startsOn, ends_on: endsOn, all_day: allDay, start_time: startTime, end_time: endTime,
    location: String(input.location ?? '').trim().slice(0, 300), notes: String(input.notes ?? '').trim().slice(0, 2000),
    project_id: projectId, visibility,
  };
}

/** Checks reminders sent with an event or an item: [{ minutesBefore, channels }], up to five. */
function cleanReminders(list) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length > MAX_REMINDERS) throw invalid(`Up to ${MAX_REMINDERS} reminders.`);
  return list.map((r) => {
    const minutes = Number(r?.minutesBefore);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 40320) throw invalid('A reminder can be up to four weeks before.');
    const channels = [...new Set((Array.isArray(r?.channels) ? r.channels : ['app']).filter((c) => CHANNELS.includes(c)))];
    return { minutesBefore: minutes, channels: channels.length ? channels : ['app'] };
  });
}

/** Replaces the person's reminders on one item. */
async function putReminders(tx, ctx, key, list) {
  await tx.query('DELETE FROM calendar_reminders WHERE user_id = app_user_id() AND item_key = $1', [key]);
  for (const r of list) {
    await tx.query('INSERT INTO calendar_reminders (company_id, user_id, item_key, minutes_before, channels) VALUES ($1, $2, $3, $4, $5)',
      [ctx.companyId, ctx.userId, key, r.minutesBefore, r.channels]);
  }
}

/** Adds an event (and the person's reminders on it). @returns the event as a calendar item */
export async function addEvent(tx, ctx, input) {
  const e = cleanEvent(input);
  const reminders = cleanReminders(input.reminders) ?? [];
  if (e.project_id && !(await tx.query('SELECT 1 FROM projects WHERE id = $1', [e.project_id])).rows.length) throw invalid('That job does not exist.');
  const cols = Object.keys(e);
  const id = (await tx.query(
    `INSERT INTO calendar_events (company_id, created_by, ${cols.join(', ')}) VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING id`,
    [ctx.companyId, ctx.userId, ...Object.values(e)],
  )).rows[0].id;
  await putReminders(tx, ctx, keyOf('event', id), reminders);
  return itemByKey(tx, keyOf('event', id));
}

/** Changes an event: only its owner, or anyone who may edit jobs when it is a company event (row-level security). */
export async function updateEvent(tx, ctx, id, input) {
  if (!UUID.test(String(id))) throw new HttpError(404, 'event_not_found');
  const e = cleanEvent(input);
  const reminders = cleanReminders(input.reminders);
  if (e.project_id && !(await tx.query('SELECT 1 FROM projects WHERE id = $1', [e.project_id])).rows.length) throw invalid('That job does not exist.');
  const cols = Object.keys(e);
  const done = await tx.query(
    `UPDATE calendar_events SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING id`,
    [id, ...Object.values(e)],
  );
  if (!done.rows.length) throw new HttpError(404, 'event_not_found', 'This event cannot be changed.');
  if (reminders) await putReminders(tx, ctx, keyOf('event', id), reminders);
  return itemByKey(tx, keyOf('event', id));
}

export async function deleteEvent(tx, id) {
  if (!UUID.test(String(id))) throw new HttpError(404, 'event_not_found');
  const done = await tx.query('DELETE FROM calendar_events WHERE id = $1 RETURNING id', [id]);
  if (!done.rows.length) throw new HttpError(404, 'event_not_found', 'This event cannot be removed.');
  // Reminders on it are the person's own; others' go with the cron when the event is gone (it finds nothing).
  await tx.query("DELETE FROM calendar_reminders WHERE item_key = $1", [keyOf('event', id)]);
}

/** Sets the person's reminders on any calendar item they can see (PUT /api/calendar/reminders). */
export async function setReminders(tx, ctx, key, list) {
  const item = await itemByKey(tx, key);
  if (!item) throw new HttpError(404, 'item_not_found', 'That calendar item is no longer there.');
  if (item.kind !== 'event' && KINDS[item.kind].money && !(ctx.permissions ?? []).includes('financials.view')) throw new HttpError(404, 'item_not_found');
  await putReminders(tx, ctx, key, cleanReminders(list) ?? []);
  return { key, reminders: (await tx.query('SELECT id, minutes_before AS "minutesBefore", channels FROM calendar_reminders WHERE user_id = app_user_id() AND item_key = $1 ORDER BY minutes_before', [key])).rows };
}

/** The person's in-app reminders that have gone off and are not closed yet (Home). */
export async function dueReminders(tx) {
  const rows = (await tx.query(
    `SELECT id, item_key AS "itemKey", minutes_before AS "minutesBefore", fired_for AS "firedFor" FROM calendar_reminders
      WHERE user_id = app_user_id() AND 'app' = ANY(channels) AND fired_for IS NOT NULL AND dismissed_for IS DISTINCT FROM fired_for
      ORDER BY fired_for DESC LIMIT 20`,
  )).rows;
  const out = [];
  for (const r of rows) {
    const item = await itemByKey(tx, r.itemKey).catch(() => null);
    if (item) out.push({ id: r.id, firedFor: r.firedFor, item });
  }
  return out;
}

export async function dismissReminder(tx, id) {
  if (!UUID.test(String(id))) throw new HttpError(404, 'reminder_not_found');
  // Closed for this time only: if the item moves and the reminder goes again, it shows again.
  await tx.query('UPDATE calendar_reminders SET dismissed_for = fired_for WHERE id = $1', [id]);
}

/** A Pacific wall-clock day and time as an instant (handles daylight saving). */
export function pacificInstant(day, time) {
  const [y, m, d] = day.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, min);
  const offsetAt = (t) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute) - t;
  };
  let t = guess - offsetAt(guess);
  t = guess - offsetAt(t);
  return new Date(t);
}

/** "Tue, Dec 22 at 2:00 PM" (or "Tue, Dec 22" for an all-day item), for texts and e-mails. */
function whenWords(item) {
  const d = new Date(`${item.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  if (!item.time) return d;
  const [h, m] = item.time.split(':').map(Number);
  return `${d} at ${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * Sends the reminders that are due: by text (to a mobile with texts on), by e-mail, and/or onto Home. Runs every 15
 * minutes. Each item is read with its person's own access, so nobody is reminded of something they can no longer
 * see (a job they were taken off, money after losing money access). @returns how many reminders went off
 */
export async function runReminders({ db, texter, mailer, origin = '', now = new Date() }) {
  const pending = (await withSystem(db, (sys) => sys.query(
    `SELECT r.id, r.company_id AS "companyId", r.user_id AS "userId", r.item_key AS "itemKey", r.minutes_before AS "minutesBefore", r.channels,
            r.fired_for AS "firedFor", c.name AS company, m.mobile, m.sms_ok AS "smsOk", m.role, m.granted_permissions AS grants,
            m.job_scope AS "jobScope", u.email,
            COALESCE(NULLIF(u.full_name, ''), u.email) AS name
       FROM calendar_reminders r JOIN companies c ON c.id = r.company_id
       JOIN memberships m ON m.company_id = r.company_id AND m.user_id = r.user_id AND m.status = 'active'
       JOIN users u ON u.id = r.user_id`,
  ))).rows;
  let fired = 0;
  for (const r of pending) {
    try {
      const ctx = { companyId: r.companyId, userId: r.userId, role: r.role, jobScope: r.jobScope, permissions: effectivePermissions(r.role, r.grants, r.jobScope) };
      if (KINDS[splitKey(r.itemKey).kind].money && !ctx.permissions.includes('financials.view')) continue;
      const item = await withTenant(db, ctx, (tx) => itemByKey(tx, r.itemKey));
      if (!item || !DAY.test(item.date ?? '')) continue;
      const base = pacificInstant(item.date, item.time ?? ALL_DAY_AT);
      const fireAt = new Date(base.getTime() - r.minutesBefore * 60000);
      if (now < fireAt || now.getTime() > base.getTime() + 12 * 3600000) continue;
      if (r.firedFor && new Date(r.firedFor).getTime() === base.getTime()) continue;
      // Claimed first, so two runs never send the same reminder twice.
      const claimed = await withSystem(db, (sys) => sys.query(
        'UPDATE calendar_reminders SET fired_for = $2 WHERE id = $1 AND fired_for IS DISTINCT FROM $2 RETURNING id', [r.id, base.toISOString()],
      ));
      if (!claimed.rows.length) continue;
      fired += 1;
      const words = `${item.title}${item.sub ? ` (${item.sub})` : ''}, ${whenWords(item)}`;
      const link = origin ? `${origin}/${item.href ?? '#/jobs'}` : '';
      if (r.channels.includes('text') && texter?.configured && r.smsOk) {
        const to = e164(r.mobile);
        if (to) await texter.send(to, `${r.company}: Reminder: ${words}`.slice(0, 300)).catch(() => {});
      }
      if (r.channels.includes('email') && mailer?.configured && r.email) {
        await mailer.send({
          to: r.email, fromName: r.company, subject: `Reminder: ${item.title}`,
          text: `Reminder: ${words}.${item.location ? `\nWhere: ${item.location}` : ''}${link ? `\n\nOpen in Tectura: ${link}` : ''}\n`,
        }).catch(() => {});
      }
    } catch (err) {
      console.error(`Calendar reminder failed: ${err?.code ?? err?.name ?? 'error'}`);
    }
  }
  return fired;
}
