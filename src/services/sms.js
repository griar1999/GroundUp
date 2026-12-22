// src/services/sms.js
// Text message alerts to crew and clients, sent through Brevo (or Twilio).
// createTexter is the texting service's side (one Metivo account: BREVO_API_KEY
// and BREVO_SMS_SENDER, set on the server); the rest decides
// who gets which alert, sends it once and records it. Called from src/app.js
// when things happen (someone is put on a job, a date is set, an invoice is
// sent, a payment is recorded) and once a day from src/worker.js for the
// alerts that depend on the calendar. Settings, Team, the client form and a
// job's "Texts sent" card (public/app.js) show and change what is used here.
// Reads/writes: sms_log, memberships.sms_ok, clients.sms_ok, subs.sms_ok (0077). Reads:
// companies (name, sms_alerts), projects, project_assignments, memberships,
// clients, project_tasks, invoices. Schema and rules: 0041_text_alerts.sql.
//
// Rules:
//   * Subcontractors count as the team (owner, 2026-12-22): every crew alert also goes to the subs with a
//     subcontract on the job (or the subIds given, as at an award), at the sub's phone, when their switch is on.
//   * A text goes only to someone with a mobile number on file whose texting
//     switch is on (their agreement), and only for alerts the company has on.
//   * Each alert goes out once per person and occasion (sms_log.dedupe_key).
//   * When the texting service says the person opted out, their switch is
//     turned off.
//   * With Twilio the first text to someone says how to opt out; Brevo handles
//     opt-outs itself and counts a text that mentions STOP as marketing.
//   * Nothing here throws into the request that caused it, and the logs never
//     hold a number, a name or the wording: only that a send failed.
//   * Days are Pacific calendar days, like the rest of the schedule.

import { withSystem } from '../db/tenant.js';

/** Every alert: who it goes to, its label on the Settings screen, and its wording. */
export const ALERTS = {
  crew_assigned: { to: 'crew', label: 'Put on a job', text: (v) => `You're on ${v.job}${v.place ? `, ${v.place}` : ''}.${v.start ? ` Starts ${v.start}.` : ''}` },
  crew_start_7: { to: 'crew', label: 'Job starts in 7 days', text: (v) => `${v.job} starts in 7 days, ${v.start}.` },
  crew_start_1: { to: 'crew', label: 'Job starts tomorrow', text: (v) => `${v.job} starts tomorrow, ${v.start}.` },
  schedule_set: { to: 'client', label: 'Schedule is set', text: (v) => `The schedule for ${v.job} is set. Construction starts ${v.start}.` },
  construction_start: { to: 'client', label: 'Construction start', text: (v) => `Construction on ${v.job} starts today.` },
  delivery_scheduled: { to: 'client', label: 'Delivery scheduled', text: (v) => `${v.step} for ${v.job} is scheduled for ${v.date}.` },
  delivery_tomorrow: { to: 'client', label: 'Delivery tomorrow', text: (v) => `Reminder, ${v.step} for ${v.job} is tomorrow, ${v.date}.` },
  invoice_sent: { to: 'client', label: 'Invoice sent', text: (v) => `Invoice ${v.number} for ${v.job} was sent to your e-mail.` },
  invoice_due: { to: 'client', label: 'Invoice due', text: (v) => `Reminder, invoice ${v.number} for ${v.job} is waiting for payment.` },
  payment_received: { to: 'client', label: 'Payment received', text: (v) => `Thank you. We received your payment for ${v.job}.` },
};

/** A step that is a delivery (the same test the schedule uses for orders and deliveries). */
export const isDelivery = (title) => /(floor|fixture|deliver)/i.test(String(title ?? ''));

/** A US or international number as Twilio wants it (+15551234567), or null when it is not a phone number. */
export function e164(number) {
  const text = String(number ?? '').trim();
  const digits = text.replace(/\D/g, '');
  if (text.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

/** "Jan 14": a calendar day (YYYY-MM-DD) as a text shows it. */
const shortDay = (day) => (day ? new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '');
/** Today as a Pacific calendar day, and a day `n` days from it. */
export const pacificDay = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(now);
const plusDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * The service that carries the texts. Brevo when BREVO_API_KEY and
 * BREVO_SMS_SENDER are set (the sender is the number registered with Brevo
 * for the United States, or a short name where countries allow one); Twilio
 * when TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM are set instead.
 * With neither, nothing is sent (configured is false).
 * send(to, body) takes the number as +15551234567 and answers { ok, code }:
 * code is the service's own error code when it refused, never the wording.
 * optOutLine: whether the first text to someone should say how to opt out.
 * Brevo treats a text that mentions STOP as marketing (which it only sends at
 * certain hours), and handles opt-outs itself, so the line is left off there.
 */
export function createTexter(env = {}, fetchFn = fetch) {
  if (env.BREVO_API_KEY && env.BREVO_SMS_SENDER) {
    return {
      configured: true,
      provider: 'brevo',
      optOutLine: false,
      async send(to, body) {
        try {
          const res = await fetchFn('https://api.brevo.com/v3/transactionalSMS/send', {
            method: 'POST',
            headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
            // Brevo takes the number with its country code and no plus sign.
            body: JSON.stringify({ sender: String(env.BREVO_SMS_SENDER), recipient: to.replace(/^\+/, ''), content: body, type: 'transactional' }),
          });
          if (res.ok) return { ok: true, code: '' };
          const answer = await res.json().catch(() => ({}));
          return { ok: false, code: String(answer.code ?? res.status).slice(0, 20) };
        } catch (err) {
          return { ok: false, code: String(err?.name ?? 'error').slice(0, 20) };
        }
      },
    };
  }
  const sid = env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN;
  const from = env.TWILIO_FROM;
  const configured = Boolean(sid && token && from);
  return {
    configured,
    provider: configured ? 'twilio' : null,
    optOutLine: true,
    async send(to, body) {
      if (!configured) return { ok: false, code: 'not_configured' };
      try {
        const form = new URLSearchParams({ To: to, Body: body });
        form.set(String(from).startsWith('MG') ? 'MessagingServiceSid' : 'From', from);
        const res = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`${sid}:${token}`)}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: form,
        });
        if (res.ok) return { ok: true, code: '' };
        const answer = await res.json().catch(() => ({}));
        return { ok: false, code: String(answer.code ?? res.status).slice(0, 20) };
      } catch (err) {
        return { ok: false, code: String(err?.name ?? 'error').slice(0, 20) };
      }
    },
  };
}

/** Whether a company has an alert on: a missing choice counts as on. */
const isOn = (alerts, kind) => alerts?.[kind] !== false;

/**
 * Sends one alert about a job to whoever it is for: `userIds` (crew) or the
 * job's client. `occasion` distinguishes repeats that should each be sent
 * (a date, an invoice number); the same alert, person and occasion is sent
 * once. Never throws. @returns how many texts were handed to Twilio
 */
export async function notify({ db, texter }, companyId, kind, { projectId, userIds = [], subIds = null, values = {}, occasion = '' }) {
  const alert = ALERTS[kind];
  if (!alert || !texter?.configured || !companyId || !projectId) return 0;
  try {
    const job = (await withSystem(db, (sys) => sys.query(
      `SELECT p.name, p.address, p.city, p.client_id AS "clientId", to_char(p.start_date, 'YYYY-MM-DD') AS start, c.name AS company, c.sms_alerts AS alerts
         FROM projects p JOIN companies c ON c.id = p.company_id WHERE p.id = $1 AND p.company_id = $2 AND p.archived_at IS NULL`,
      [projectId, companyId],
    ))).rows[0];
    if (!job || !isOn(job.alerts, kind)) return 0;
    const people = alert.to === 'crew'
      ? (await withSystem(db, (sys) => sys.query(
        `SELECT m.user_id AS id, COALESCE(NULLIF(u.full_name, ''), u.email) AS name, m.mobile
           FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.company_id = $1 AND m.user_id = ANY($2::uuid[]) AND m.status = 'active' AND m.sms_ok AND m.mobile <> ''`,
        [companyId, userIds],
      ))).rows.concat((await withSystem(db, (sys) => sys.query(
        // The job's subs: those named, or every sub with a subcontract on it.
        `SELECT s.id, COALESCE(NULLIF(s.contact_name, ''), s.name) AS name, s.phone AS mobile, 'sub' AS kind
           FROM subs s WHERE s.company_id = $1 AND NOT s.archived AND s.sms_ok AND s.phone <> ''
            AND (CASE WHEN $3::uuid[] IS NULL THEN EXISTS (SELECT 1 FROM subcontracts c WHERE c.sub_id = s.id AND c.project_id = $2) ELSE s.id = ANY($3::uuid[]) END)`,
        [companyId, projectId, subIds],
      ))).rows)
      : (await withSystem(db, (sys) => sys.query(
        // The client's mobile, or its main phone when no separate mobile was given.
        `SELECT id, name, COALESCE(NULLIF(mobile, ''), phone) AS mobile FROM clients WHERE id = $1 AND company_id = $2 AND sms_ok AND archived_at IS NULL`,
        [job.clientId, companyId],
      ))).rows;
    const words = { job: job.name, place: [job.address, job.city].filter(Boolean).join(', ').slice(0, 80), start: shortDay(job.start), ...values };
    let sent = 0;
    for (const person of people) {
      const to = e164(person.mobile);
      if (!to) continue;
      const key = `${kind}:${projectId}:${person.id}:${occasion}`.slice(0, 200);
      // The row is written first: if it is already there, this alert has gone out (or is going out) and is skipped.
      const claimed = await withSystem(db, async (sys) => {
        const first = (await sys.query('SELECT 1 FROM sms_log WHERE company_id = $1 AND recipient_id = $2 LIMIT 1', [companyId, person.id])).rows.length === 0;
        const row = (await sys.query(
          `INSERT INTO sms_log (company_id, project_id, kind, recipient_kind, recipient_id, recipient_name, to_last4, dedupe_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (company_id, dedupe_key) DO NOTHING RETURNING id`,
          [companyId, projectId, kind, person.kind ?? alert.to, person.id, String(person.name ?? '').slice(0, 200), to.slice(-4), key],
        )).rows[0];
        return row ? { id: row.id, first } : null;
      });
      if (!claimed) continue;
      // The company's name leads, so the receiver knows who is texting; the first text says how to stop them.
      const body = `${job.company}: ${alert.text(words)}${claimed.first && texter.optOutLine ? ' Reply STOP to opt out, HELP for help. Msg & data rates may apply.' : ''}`.slice(0, 600);
      const result = await texter.send(to, body);
      await withSystem(db, async (sys) => {
        await sys.query('UPDATE sms_log SET status = $2, error_code = $3 WHERE id = $1', [claimed.id, result.ok ? 'sent' : 'failed', result.ok ? '' : result.code]);
        // The person opted out with the texting service (Twilio's 21610 after a STOP reply; a Brevo
        // refusal that names a blacklisted or unsubscribed number). Their switch goes off so nothing more is tried.
        if (result.code === '21610' || /blacklist|unsubscrib/i.test(result.code)) await sys.query(person.kind === 'sub' ? 'UPDATE subs SET sms_ok = false WHERE company_id = $1 AND id = $2' : alert.to === 'crew' ? 'UPDATE memberships SET sms_ok = false WHERE company_id = $1 AND user_id = $2' : 'UPDATE clients SET sms_ok = false WHERE company_id = $1 AND id = $2', [companyId, person.id]);
      });
      if (result.ok) sent += 1;
    }
    return sent;
  } catch (err) {
    // The kind of failure only: never a number, a name or the wording.
    console.error(`Text alert not sent: ${err?.code ?? err?.name ?? 'error'}`);
    return 0;
  }
}

/**
 * The daily alerts, for every company (run by the Worker's schedule in the
 * morning, Pacific time): job starts in 7 days / tomorrow (crew on the job),
 * construction starts today, a delivery is tomorrow, and an invoice sent 7
 * days ago is still unpaid (client). @returns how many texts were sent
 */
export async function runDailyTexts({ db, texter, today = pacificDay() }) {
  if (!texter?.configured) return 0;
  const deps = { db, texter };
  let sent = 0;
  const q = (sql, params) => withSystem(db, (sys) => sys.query(sql, params)).then((r) => r.rows);
  for (const [kind, days] of [['crew_start_7', 7], ['crew_start_1', 1]]) {
    const day = plusDays(today, days);
    for (const p of await q(`SELECT p.id, p.company_id AS "companyId", ARRAY(SELECT a.user_id FROM project_assignments a WHERE a.project_id = p.id) AS crew FROM projects p WHERE p.archived_at IS NULL AND p.start_date = $1::date`, [day])) {
      sent += await notify(deps, p.companyId, kind, { projectId: p.id, userIds: p.crew, occasion: day });
    }
  }
  for (const p of await q('SELECT id, company_id AS "companyId" FROM projects WHERE archived_at IS NULL AND start_date = $1::date', [today])) {
    sent += await notify(deps, p.companyId, 'construction_start', { projectId: p.id, occasion: today });
  }
  const tomorrow = plusDays(today, 1);
  for (const t of await q(`SELECT t.id, t.title, t.project_id AS "projectId", t.company_id AS "companyId" FROM project_tasks t JOIN projects p ON p.id = t.project_id AND p.archived_at IS NULL WHERE NOT t.is_done AND t.date_kind = 'due' AND t.due_date = $1::date`, [tomorrow])) {
    if (isDelivery(t.title)) sent += await notify(deps, t.companyId, 'delivery_tomorrow', { projectId: t.projectId, values: { step: t.title, date: shortDay(tomorrow) }, occasion: `${t.id}:${tomorrow}` });
  }
  // An invoice sent a week ago with nothing received against its payment line yet.
  for (const i of await q(
    `SELECT i.id, i.number, i.project_id AS "projectId", i.company_id AS "companyId"
       FROM invoices i JOIN project_payments pp ON pp.id = i.payment_id
      WHERE i.status = 'sent' AND (i.sent_at AT TIME ZONE 'America/Los_Angeles')::date = $1::date AND pp.paid_cents < pp.amount_cents`,
    [plusDays(today, -7)],
  )) {
    sent += await notify(deps, i.companyId, 'invoice_due', { projectId: i.projectId, values: { number: i.number }, occasion: i.id });
  }
  return sent;
}

/** Which alerts the company has on, in the order the Settings screen lists them. */
export async function getAlerts(tx, texter) {
  const alerts = (await tx.query('SELECT sms_alerts AS alerts FROM companies WHERE id = app_company_id()')).rows[0]?.alerts ?? {};
  return { available: Boolean(texter?.configured), alerts: Object.entries(ALERTS).map(([key, a]) => ({ key, to: a.to, label: a.label, on: isOn(alerts, key) })) };
}

/** Saves the company's choices: only known alerts, only true or false. */
export async function saveAlerts(tx, input, texter) {
  const clean = Object.fromEntries(Object.keys(ALERTS).filter((key) => typeof input?.[key] === 'boolean').map((key) => [key, input[key]]));
  await tx.query('UPDATE companies SET sms_alerts = sms_alerts || $1::jsonb WHERE id = app_company_id()', [JSON.stringify(clean)]);
  return getAlerts(tx, texter);
}

/** The texts sent about one job, newest first (row-level security: people who run jobs, this company). */
export async function jobTexts(tx, projectId) {
  return (await tx.query(
    `SELECT id, kind, recipient_name AS "to", status, to_char(created_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS "on" FROM sms_log WHERE project_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [projectId],
  )).rows.map((r) => ({ ...r, label: ALERTS[r.kind]?.label ?? r.kind }));
}
