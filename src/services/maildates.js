// src/services/maildates.js
// Calendar's "Find dates in my email" (owner, 2026-12-22: "anything with a date ... like Fixtures scheduled for job
// 6626 for Jan 7th, add those in the calendar"). Looks through the signed-in person's own recent mail for scheduled
// work and offers each date found as a suggested event; the person ticks which to add (then POST
// /api/calendar/events, src/services/calendar.js). Nothing is added or stored here.
// Route: POST /api/calendar/find-in-mail (src/app.js), under the AI reader's daily cap (receipts.readCapped).
// Reads: mail_threads (this person's own index, row-level security), projects, calendar_events; the conversations
// themselves from the person's Gmail (src/services/mail.js mailbox); the reading is reader.findDates
// (src/services/receipts.js). Shown by the Calendar's sheet in public/app.js.
//
// Rules:
//   * A mailbox is personal: only the person's own connected Gmail is read, as on Mail.
//   * Only what the reading needs leaves Tectura: each e-mail's subject, sender, date and own text (quoted replies
//     cut, each message and the whole batch capped), and the company's open job names. Recent mail only: 30 days.
//   * Every date the reader names is checked here: a real day from a week ago to a year ahead, an e-mail that was
//     sent to it, and a job of this company. One already on the calendar (same day, job and title) is marked added.

import { HttpError } from '../errors.js';
import { withTenant } from '../db/tenant.js';
import { mailbox } from './mail.js';
import { ownText } from './mailjobs.js';

// The mail worth reading: subject or preview mentions a date or scheduled work, or the conversation is filed on a job.
const SCHEDULE_WORDS = String.raw`(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? ?[0-9]|[0-9]{1,2}/[0-9]{1,2}|monday|tuesday|wednesday|thursday|friday|saturday|tomorrow|next week|schedul|deliver|install|inspect|walk ?through|site visit|meeting|due|deadline|start|fixture|floor`;
const MAX_THREADS = 25;
const PER_MESSAGE = 1800;
const PER_BATCH = 40000;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
// A real calendar day: JavaScript would roll "2027-02-31" over to March 3, so the day must read back unchanged.
const realDay = (day) => { const d = DAY.test(day) && new Date(`${day}T12:00:00Z`); return Boolean(d) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day; };
const plusDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * Finds dates in the person's recent mail. `read(input)` runs the reader under the daily cap (src/app.js).
 * @returns { suggestions: [{ key, title, date, time, projectId, jobName, subject, from, quote, threadId, added }], scanned }
 */
export async function findMailDates(deps, ctx, { today, read }) {
  const box = await mailbox(deps, ctx);
  if (!box) throw new HttpError(409, 'mail_not_connected', 'Connect Gmail on Mail first, then dates can be found in it.');
  const { threads, jobs } = await withTenant(deps.db, ctx, async (tx) => ({
    threads: (await tx.query(
      `SELECT gmail_thread_id AS id, subject, senders, project_id AS "projectId" FROM mail_threads
        WHERE last_at > now() - interval '30 days' AND NOT ('TRASH' = ANY(labels)) AND NOT ('SPAM' = ANY(labels)) AND NOT ('DRAFT' = ANY(labels) AND message_count = 1)
          AND (project_id IS NOT NULL OR (subject || ' ' || snippet) ~* $1)
        ORDER BY last_at DESC LIMIT ${MAX_THREADS}`,
      [SCHEDULE_WORDS],
    )).rows,
    jobs: (await tx.query("SELECT id, name, job_number AS \"jobNumber\" FROM projects WHERE archived_at IS NULL ORDER BY name LIMIT 300")).rows,
  }));
  if (!threads.length) return { suggestions: [], scanned: 0 };

  // Each conversation's last few messages, own words only, newest last; the whole batch stays under PER_BATCH.
  const mails = [];
  let size = 0;
  for (const [i, t] of threads.entries()) {
    const messages = ((await box.app.thread(box.tokens, t.id).catch(() => null)) ?? []).filter((m) => !m.draft).slice(-3);
    if (!messages.length) continue;
    const last = messages[messages.length - 1];
    const text = messages.map((m) => `${m.sent ? 'Me' : m.from}, ${String(m.at ?? '').slice(0, 10)}:\n${ownText(m.text ?? '').trim().slice(0, PER_MESSAGE)}`).join('\n\n');
    if (size + text.length > PER_BATCH) break;
    size += text.length;
    mails.push({ key: `m${i + 1}`, threadId: t.id, subject: t.subject.slice(0, 200), from: String(last.from ?? t.senders ?? '').slice(0, 120), date: String(last.at ?? '').slice(0, 10), text, projectId: t.projectId });
  }
  if (!mails.length) return { suggestions: [], scanned: 0 };
  const jobKeys = jobs.map((j, i) => ({ key: `j${i + 1}`, id: j.id, name: [j.name, j.jobNumber && j.jobNumber !== j.name ? `(job ${j.jobNumber})` : ''].filter(Boolean).join(' ') }));
  const found = await read({ today, jobs: jobKeys.map(({ key, name }) => ({ key, name })), mails: mails.map(({ key, date, from, subject, text }) => ({ key, date, from, subject, text })) });

  const mailOf = new Map(mails.map((m) => [m.key, m]));
  const jobOf = new Map(jobKeys.map((j) => [j.key, j]));
  const seen = new Set();
  const suggestions = [];
  for (const x of found.items ?? []) {
    const mail = mailOf.get(x.mail);
    if (!mail || !x.title || !realDay(x.date)) continue;
    if (x.date < plusDays(today, -7) || x.date > plusDays(today, 366)) continue;
    // The job the reader named, else the job the conversation is filed under on Mail.
    const job = jobOf.get(x.job) ?? jobKeys.find((j) => j.id === mail.projectId) ?? null;
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(x.time) ? x.time : null;
    const dedupe = `${x.date}|${job?.id ?? ''}|${x.title.toLowerCase()}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    suggestions.push({ key: `${mail.threadId}:${suggestions.length}`, title: x.title, date: x.date, time, projectId: job?.id ?? null, jobName: job ? jobs.find((j) => j.id === job.id).name : null, subject: mail.subject, from: mail.from, quote: x.quote, threadId: mail.threadId, added: false });
  }
  // Already on the calendar: an event on the same day and job with the same title.
  if (suggestions.length) {
    const have = await withTenant(deps.db, ctx, (tx) => tx.query(
      "SELECT to_char(starts_on, 'YYYY-MM-DD') AS day, project_id AS \"projectId\", lower(title) AS title FROM calendar_events WHERE starts_on = ANY($1::date[])",
      [[...new Set(suggestions.map((s) => s.date))]],
    ));
    const onCal = new Set(have.rows.map((r) => `${r.day}|${r.projectId ?? ''}|${r.title}`));
    for (const s of suggestions) s.added = onCal.has(`${s.date}|${s.projectId ?? ''}|${s.title.toLowerCase()}`);
  }
  suggestions.sort((a, b) => a.date.localeCompare(b.date));
  return { suggestions, scanned: mails.length };
}
