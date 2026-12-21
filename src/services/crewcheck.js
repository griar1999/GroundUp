// src/services/crewcheck.js
// The morning crew check (owner, 2026-12-21, modelled on ProBlu's "Morning crew check"). On the days and at the
// time a company picks, each foreman it chose gets a text: "Which crew members are on site today?", naming the
// jobs they are on. Their reply comes back through Twilio (POST /api/public/sms-in in src/app.js), is kept word
// for word, and the crew members it names are picked out, so the office sees who is on site without calling.
//
// Screens: Settings > Morning crew check (the routine and the last week's answers) and a job's "Crew on site"
// card (public/app.js). Routes: GET/PUT /api/crew-check, GET /api/projects/:id/crew-answers, POST
// /api/public/sms-in. The send runs every 15 minutes from src/worker.js (the cron in wrangler.jsonc).
// Reads/writes: companies.crew_check, crew_check_answers, sms_log (kind 'crew_check'). Reads: memberships,
// users, projects, project_assignments, status_options. Schema and rules: db/migrations/0073_crew_check.sql.
//
// Rules:
//   * Same consent rule as every text (src/services/sms.js): a mobile number on file and the person's texting
//     switch on. Each foreman gets the check once a day (sms_log.dedupe_key), however often the cron runs.
//   * Times and days are Pacific, like the rest of the schedule. A check goes out in the hour after its time, so
//     a routine switched on at 3 PM for 7 AM waits for tomorrow instead of texting in the afternoon.
//   * Replies are only accepted from a number that was sent a check in the last 7 days, and only with Twilio's
//     signature (made with TWILIO_AUTH_TOKEN), so nobody can post made-up crew reports.
//   * Twilio's own keywords (STOP, START, HELP) are left to Twilio: they are not crew reports.
//   * Nothing here writes a number, a name or the wording to the logs.

import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { e164, pacificDay } from './sms.js';

const ZONE = 'America/Los_Angeles';
export const DEFAULT_QUESTION = 'Good morning. Which crew members are on site today? Reply with their names.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
// Twilio answers these itself (opt-out and help); they are not replies to the check.
const KEYWORDS = /^(stop|stopall|unsubscribe|cancel|end|quit|start|unstop|yes|help|info)$/i;

/** The routine as stored, with every field filled in (off, weekdays at 7:00, the usual question, nobody). */
export function routineOf(stored) {
  const r = stored && typeof stored === 'object' ? stored : {};
  return {
    on: r.on === true,
    days: Array.isArray(r.days) ? r.days.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7) : [1, 2, 3, 4, 5],
    time: CLOCK.test(r.time) ? r.time : '07:00',
    question: typeof r.question === 'string' && r.question.trim() ? r.question.trim() : DEFAULT_QUESTION,
    to: Array.isArray(r.to) ? r.to.filter((id) => UUID.test(id)) : [],
  };
}

/** Pacific weekday (1 = Monday .. 7 = Sunday) of a calendar day YYYY-MM-DD. */
const weekday = (day) => new Date(`${day}T12:00:00Z`).getUTCDay() || 7;
const plusDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** Minutes since Pacific midnight. */
function pacificMinutes(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((p) => [p.type, p.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
}
const minutesOf = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

/** Whether the check is due now: on, today is one of its days, and it is within the hour after its time. */
export function isDue(routine, now = new Date()) {
  if (!routine.on || !routine.days.includes(weekday(pacificDay(now)))) return false;
  const late = pacificMinutes(now) - minutesOf(routine.time);
  return late >= 0 && late < 60;
}

/** When the check next goes out: { day: 'YYYY-MM-DD', time: 'HH:MM' } (Pacific), or null when it is off. */
export function nextRun(routine, now = new Date()) {
  if (!routine.on || routine.days.length === 0) return null;
  const today = pacificDay(now);
  for (let n = 0; n <= 7; n += 1) {
    const day = plusDays(today, n);
    if (!routine.days.includes(weekday(day))) continue;
    if (n === 0 && pacificMinutes(now) > minutesOf(routine.time)) continue;
    return { day, time: routine.time };
  }
  return null;
}

/** The jobs a foreman is on today: assigned, a job (not a bid), not archived or in a closed group, and today
 *  between its start date and its end date (no end date: still running). */
async function jobsToday(sys, companyId, userId, day) {
  return (await sys.query(
    `SELECT p.id, p.name FROM projects p
       JOIN project_assignments a ON a.project_id = p.id AND a.user_id = $2
       LEFT JOIN status_options g ON g.company_id = p.company_id AND g.id = p.group_id
      WHERE p.company_id = $1 AND p.archived_at IS NULL AND p.stage = 'job' AND NOT COALESCE(g.is_closed, false)
        AND p.start_date <= $3::date AND (p.end_date IS NULL OR p.end_date >= $3::date)
      ORDER BY p.start_date DESC LIMIT 5`,
    [companyId, userId, day],
  )).rows;
}

/**
 * Sends the check to every foreman of every company whose check is due now (the Worker's 15-minute cron).
 * @returns how many texts were handed to the texting service
 */
export async function runCrewChecks({ db, texter, now = new Date() }) {
  if (!texter?.configured) return 0;
  const day = pacificDay(now);
  let sent = 0;
  const companies = (await withSystem(db, (sys) => sys.query(`SELECT id, name, crew_check FROM companies WHERE crew_check->>'on' = 'true'`))).rows;
  for (const company of companies) {
    const routine = routineOf(company.crew_check);
    if (!isDue(routine, now) || routine.to.length === 0) continue;
    try {
      const people = (await withSystem(db, (sys) => sys.query(
        `SELECT m.user_id AS id, COALESCE(NULLIF(u.full_name, ''), u.email) AS name, m.mobile
           FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.company_id = $1 AND m.user_id = ANY($2::uuid[]) AND m.status = 'active' AND m.sms_ok AND m.mobile <> ''`,
        [company.id, routine.to],
      ))).rows;
      for (const person of people) {
        const to = e164(person.mobile);
        if (!to) continue;
        // The log row is written first: if it is already there, today's check has gone (or is going) to them.
        const claimed = await withSystem(db, async (sys) => {
          const first = (await sys.query('SELECT 1 FROM sms_log WHERE company_id = $1 AND recipient_id = $2 LIMIT 1', [company.id, person.id])).rows.length === 0;
          const jobs = await jobsToday(sys, company.id, person.id, day);
          const row = (await sys.query(
            `INSERT INTO sms_log (company_id, project_id, kind, recipient_kind, recipient_id, recipient_name, to_last4, dedupe_key)
             VALUES ($1, $2, 'crew_check', 'crew', $3, $4, $5, $6) ON CONFLICT (company_id, dedupe_key) DO NOTHING RETURNING id`,
            [company.id, jobs[0]?.id ?? null, person.id, String(person.name ?? '').slice(0, 200), to.slice(-4), `crew_check:${person.id}:${day}`],
          )).rows[0];
          return row ? { id: row.id, first, jobs } : null;
        });
        if (!claimed) continue;
        const where = claimed.jobs.length ? ` ${claimed.jobs.length === 1 ? 'Job' : 'Jobs'}: ${claimed.jobs.map((j) => j.name).join(', ')}.` : '';
        const body = `${company.name}: ${routine.question}${where}${claimed.first && texter.optOutLine ? ' Reply STOP to opt out, HELP for help. Msg & data rates may apply.' : ''}`.slice(0, 600);
        const result = await texter.send(to, body);
        await withSystem(db, async (sys) => {
          await sys.query('UPDATE sms_log SET status = $2, error_code = $3 WHERE id = $1', [claimed.id, result.ok ? 'sent' : 'failed', result.ok ? '' : result.code]);
          // They opted out with the texting service (see src/services/sms.js): their switch goes off.
          if (result.code === '21610' || /blacklist|unsubscrib/i.test(result.code)) await sys.query('UPDATE memberships SET sms_ok = false WHERE company_id = $1 AND user_id = $2', [company.id, person.id]);
        });
        if (result.ok) sent += 1;
      }
    } catch (err) {
      console.error(`Crew check not sent: ${err?.code ?? err?.name ?? 'error'}`);
    }
  }
  return sent;
}

/**
 * Whether a request really comes from Twilio: X-Twilio-Signature is the base64 HMAC-SHA1, keyed with the
 * account's auth token, of the full URL Twilio called followed by every posted field (name then value, names
 * sorted). Compared in constant time.
 */
export async function genuineTwilio(authToken, url, params, signature) {
  if (!authToken || !signature) return false;
  const data = url + [...params.keys()].sort().map((k) => k + params.get(k)).join('');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(authToken), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
  const expected = btoa(String.fromCharCode(...mac));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

/** Lower case without accents, so "Andrés" matches "andres". */
const plain = (text) => String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * The crew members a reply names: a full name anywhere in it, or a first name that only one person in the company
 * has. "I", "me" or "yo" count the foreman who answered.
 */
export function namesIn(text, people, senderId) {
  const words = ` ${plain(text).replace(/[^a-z0-9]+/g, ' ')} `;
  const firsts = new Map();
  for (const p of people) {
    const first = plain(p.name).split(/\s+/)[0];
    if (first) firsts.set(first, (firsts.get(first) ?? 0) + 1);
  }
  const found = new Set();
  for (const p of people) {
    const full = plain(p.name).replace(/[^a-z0-9]+/g, ' ').trim();
    if (!full) continue;
    const first = full.split(' ')[0];
    if ((full.includes(' ') && words.includes(` ${full} `)) || (first.length >= 2 && firsts.get(first) === 1 && words.includes(` ${first} `))) found.add(p.id);
  }
  if (senderId && /\s(i|me|myself|yo)\s/.test(words)) found.add(senderId);
  return [...found];
}

/**
 * A text that came back to Tectura's number. When it answers a crew check sent in the last 7 days it is kept on
 * today's date with the names it mentions and the foreman's jobs. @returns the words to text back, or null for
 * nothing (an unknown number, or one of Twilio's keywords)
 */
export async function receiveReply({ db, from, body, now = new Date() }) {
  const words = String(body ?? '').trim().slice(0, 1600);
  const digits = String(from ?? '').replace(/\D/g, '');
  if (!words || KEYWORDS.test(words) || digits.length < 10) return null;
  return withSystem(db, async (sys) => {
    // The person with this mobile number who was sent a check most recently (a number can be on more than one company).
    const who = (await sys.query(
      `SELECT m.company_id AS "companyId", m.user_id AS "userId" FROM memberships m
         JOIN LATERAL (SELECT max(l.created_at) AS last FROM sms_log l WHERE l.company_id = m.company_id AND l.recipient_id = m.user_id AND l.kind = 'crew_check') s ON true
        WHERE m.status = 'active' AND right(regexp_replace(m.mobile, '\\D', '', 'g'), 10) = $1 AND s.last > now() - interval '7 days'
        ORDER BY s.last DESC LIMIT 1`,
      [digits.slice(-10)],
    )).rows[0];
    if (!who) return null;
    const day = pacificDay(now);
    const people = (await sys.query(
      `SELECT m.user_id AS id, u.full_name AS name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND m.status = 'active'`,
      [who.companyId],
    )).rows;
    const jobs = await jobsToday(sys, who.companyId, who.userId, day);
    await sys.query(
      'INSERT INTO crew_check_answers (company_id, user_id, day, body, on_site, project_ids) VALUES ($1, $2, $3, $4, $5, $6)',
      [who.companyId, who.userId, day, words, namesIn(words, people, who.userId), jobs.map((j) => j.id)],
    );
    return 'Got it, thanks.';
  });
}

// Answers as the screens show them: who answered, when, their words, who they named and the jobs.
const ANSWER_SELECT = `SELECT a.id, to_char(a.day, 'YYYY-MM-DD') AS day, to_char(a.received_at AT TIME ZONE '${ZONE}', 'HH24:MI') AS at, a.body,
       COALESCE(NULLIF(u.full_name, ''), u.email) AS name,
       ARRAY(SELECT COALESCE(NULLIF(x.full_name, ''), x.email) FROM users x WHERE x.id = ANY(a.on_site) ORDER BY 1) AS "onSite",
       COALESCE((SELECT json_agg(json_build_object('id', p.id, 'name', p.name) ORDER BY p.name) FROM projects p WHERE p.id = ANY(a.project_ids)), '[]') AS jobs
  FROM crew_check_answers a JOIN users u ON u.id = a.user_id`;

/** Settings > Morning crew check: the routine, when it next runs, who can be picked and the last week's answers. */
export async function getCheck(tx, texter, now = new Date()) {
  const stored = (await tx.query('SELECT crew_check FROM companies WHERE id = app_company_id()')).rows[0]?.crew_check;
  const routine = routineOf(stored);
  const people = (await tx.query(
    `SELECT m.user_id AS "userId", COALESCE(NULLIF(u.full_name, ''), u.email) AS name, m.mobile <> '' AS "hasMobile", m.sms_ok AS "smsOk"
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = app_company_id() AND m.status = 'active' AND m.role IN ('owner', 'office', 'pm', 'crew')
      ORDER BY 2`,
  )).rows;
  const answers = (await tx.query(`${ANSWER_SELECT} WHERE a.day >= $1::date ORDER BY a.received_at DESC LIMIT 100`, [plusDays(pacificDay(now), -6)])).rows;
  return {
    available: Boolean(texter?.configured),
    // Replies come back only through Twilio (its number sends them to /api/public/sms-in).
    replies: texter?.provider === 'twilio',
    routine,
    nextRun: nextRun(routine, now),
    people,
    answers,
  };
}

/** Saves the parts of the routine that were sent, each checked. */
export async function saveCheck(tx, input, texter) {
  const current = routineOf((await tx.query('SELECT crew_check FROM companies WHERE id = app_company_id()')).rows[0]?.crew_check);
  const next = { ...current };
  if (input?.on !== undefined) {
    if (typeof input.on !== 'boolean') throw new HttpError(400, 'invalid_on', 'Choose on or off.');
    next.on = input.on;
  }
  if (input?.days !== undefined) {
    if (!Array.isArray(input.days) || !input.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) throw new HttpError(400, 'invalid_days', 'Choose the days.');
    next.days = [...new Set(input.days)].sort();
  }
  if (input?.time !== undefined) {
    if (!CLOCK.test(input.time)) throw new HttpError(400, 'invalid_time', 'Enter a time.');
    next.time = input.time;
  }
  if (input?.question !== undefined) {
    const q = typeof input.question === 'string' ? input.question.trim() : '';
    if (q.length < 1 || q.length > 300) throw new HttpError(400, 'invalid_question', 'Write the question, up to 300 characters.');
    next.question = q;
  }
  if (input?.to !== undefined) {
    if (!Array.isArray(input.to) || !input.to.every((id) => UUID.test(id))) throw new HttpError(400, 'invalid_people', 'Choose who gets the check.');
    // Only this company's active people.
    next.to = (await tx.query(`SELECT user_id AS id FROM memberships WHERE company_id = app_company_id() AND status = 'active' AND user_id = ANY($1::uuid[])`, [input.to])).rows.map((r) => r.id);
  }
  await tx.query('UPDATE companies SET crew_check = $1::jsonb WHERE id = app_company_id()', [JSON.stringify(next)]);
  return getCheck(tx, texter);
}

/** A job's answers from the last two weeks, newest first. */
export async function jobAnswers(tx, projectId, now = new Date()) {
  return (await tx.query(`${ANSWER_SELECT} WHERE $1 = ANY(a.project_ids) AND a.day >= $2::date ORDER BY a.received_at DESC LIMIT 30`, [projectId, plusDays(pacificDay(now), -13)])).rows;
}
