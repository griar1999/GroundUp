// src/services/schedulemail.js
// The construction-schedule e-mail, written ahead of a job. Six weeks before a
// job's construction date Metivo fills the company's "Construction schedule"
// template (Settings > Templates) for that job, saves it as a draft in the
// company's sending mailbox, addressed to the project coordinator, the client
// and the client PM, and adds a To Do step due that day so a person checks the
// dates and sends it. Nothing is ever sent from here.
// Run once a day from src/worker.js. Reads: projects, clients, coordinators,
// project_tasks, templates, connections. Writes: project_tasks, audit_log, and
// one Gmail draft per job.
//
// Business rules (decided by the owner, 2026-12-06):
//   * A draft, not a send: the delivery dates and the week's plan need a
//     person's eye, and the e-mail usually wants an attachment or an edit.
//   * Which jobs: on the board (not archived), with a construction date, whose
//     name or client says "UPS": the schedule's wording is the UPS store
//     remodel week. Other kinds of job are left alone.
//   * When: the day the construction date is 42 days away. A day missed (the
//     run failed, or the date was typed late) is caught up for a week; after
//     that the moment has passed and nothing is drafted.
//   * Once per job: the To Do step is the marker. A job that has the step is
//     never drafted again, even if its date moves.
//   * The mailbox is the one the company sends Metivo's e-mails from (the Gmail
//     connection an owner or office person switched on for that). A company
//     without one still gets the To Do step, with no draft.
//   * Dates in the template are counted from the construction date:
//     {{Start}} is that day ("Monday, Oct 26th"), {{Start +7}} seven days
//     later, and so on, so the same wording fits every job. Delivery dates
//     come from the job's own steps (a step named for the floor, a step named
//     for the fixtures) and are left as a blank line to fill in when the job
//     has none. All days are calendar days; "today" is the Pacific day.
//
// Security: runs as the system with no one signed in, so every query names
// the company. Addresses come only from the job's own records. The mailbox
// tokens are opened only to save the draft; nothing here is logged but a count.

import { withSystem } from '../db/tenant.js';
import { recordAudit } from './audit.js';
import { pacificToday } from './invoices.js';
import { fillMessage } from './templates.js';
import { safeHtml } from './mail.js';

export const LEAD_DAYS = 42;
const CATCH_UP_DAYS = 6;
export const STEP_TITLE = 'Send construction schedule e-mail';
const BLANK = '______';

const dateOf = (ymd) => new Date(`${ymd}T00:00:00Z`);
const plusDays = (ymd, n) => new Date(dateOf(ymd).getTime() + n * 86400000).toISOString().slice(0, 10);
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
/** "Oct 26th" */
const shortDay = (ymd) => `${dateOf(ymd).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' })} ${ordinal(dateOf(ymd).getUTCDate())}`;
/** "Monday, Oct 26th" */
const longDay = (ymd) => `${dateOf(ymd).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' })}, ${shortDay(ymd)}`;
/** "12:00 PM" from "12:00" */
const clock = (hm) => { const [h, m] = hm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const escapeHtml = (text) => text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

/**
 * The template with this job's facts in it.
 * @param job { name, jobNumber, clientName, coordinatorName, companyName, startDate }
 * @param steps the job's steps: [{ title, dueDate, dueTime }]
 * @returns {{ subject: string, text: string }}
 */
export function writeSchedule(template, job, steps) {
  // A delivery's day comes from the job's own step for it; none yet means a blank to fill in by hand.
  const delivery = (pattern) => {
    const step = steps.find((s) => s.dueDate && pattern.test(s.title));
    return step ? `${longDay(step.dueDate)}${step.dueTime ? `, ${clock(step.dueTime)}` : ''}` : BLANK;
  };
  // {{Start +7}}: so many days after the construction date.
  const offsets = (text) => text.replace(/\{\{\s*Start\s*\+\s*(\d{1,3})\s*\}\}/gi, (whole, n) => longDay(plusDays(job.startDate, Number(n))));
  const filled = fillMessage({ subject: offsets(template.subject), body: offsets(template.body) }, {
    'Job name': job.name,
    'Job number': (`${job.jobNumber ?? ''} ${job.name}`.match(/\d{3,}/) ?? [job.name])[0],
    Client: job.clientName,
    Coordinator: job.coordinatorName,
    Company: job.companyName,
    Start: longDay(job.startDate),
    'Start date': shortDay(job.startDate),
    'Floor delivery': delivery(/floor|shaw/i),
    'Fixture delivery': delivery(/fixture|vira/i),
  });
  return { subject: filled.subject, text: filled.paragraphs.join('\n\n') };
}

/**
 * Drafts the schedule e-mail for every job that reached its six-week mark.
 * @returns {Promise<number>} how many drafts were saved
 */
export async function runScheduleDrafts({ db, connectors, today = pacificToday() }) {
  const app = connectors.app('gmail');
  const sys = (fn) => withSystem(db, fn);
  const jobs = (await sys((tx) => tx.query(
    `SELECT p.id, p.company_id AS "companyId", p.name, p.job_number AS "jobNumber", p.client_name AS "clientName", to_char(p.start_date, 'YYYY-MM-DD') AS "startDate",
            p.client_email AS "clientEmail", p.client_pm_email AS "clientPmEmail", cl.email AS "clientMainEmail",
            co.name AS "coordinatorName", co.email AS "coordinatorEmail", c.name AS "companyName"
       FROM projects p JOIN companies c ON c.id = p.company_id
       LEFT JOIN clients cl ON cl.id = p.client_id AND cl.company_id = p.company_id
       LEFT JOIN coordinators co ON co.id = p.coordinator_id AND co.company_id = p.company_id
      WHERE p.archived_at IS NULL AND p.start_date IS NOT NULL
        AND p.start_date - $2::int <= $1::date AND p.start_date - $2::int >= $1::date - $3::int
        AND (p.name ILIKE '%UPS%' OR p.client_name ILIKE '%UPS%')
        AND NOT EXISTS (SELECT 1 FROM project_tasks t WHERE t.project_id = p.id AND t.title = $4)
      ORDER BY p.start_date, p.id`,
    [today, LEAD_DAYS, CATCH_UP_DAYS, STEP_TITLE],
  ))).rows;
  let drafted = 0;
  for (const job of jobs) {
    try {
      const made = await sys(async (tx) => {
        const template = (await tx.query(`SELECT subject, body FROM templates WHERE company_id = $1 AND slot = 'construction_schedule'`, [job.companyId])).rows[0];
        if (!template) return false;
        const steps = (await tx.query(`SELECT title, to_char(due_date, 'YYYY-MM-DD') AS "dueDate", to_char(due_time, 'HH24:MI') AS "dueTime" FROM project_tasks WHERE project_id = $1 AND company_id = $2 ORDER BY due_date NULLS LAST, sort_order`, [job.id, job.companyId])).rows;
        // The company's sending mailbox, the same choice as src/services/companymail.js; the newest wins.
        const box = app && (await tx.query(
          `SELECT g.token_cipher, g.settings->>'signature' AS signature FROM connections g
             JOIN memberships m ON m.company_id = g.company_id AND m.user_id = g.user_id AND m.status = 'active' AND m.role::text IN ('owner', 'office')
            WHERE g.company_id = $1 AND g.provider = 'gmail' AND g.user_id IS NOT NULL AND g.token_cipher IS NOT NULL AND g.settings->>'sendForCompany' = 'true'
            ORDER BY g.updated_at DESC LIMIT 1`,
          [job.companyId],
        )).rows[0];
        let saved = false;
        if (box) {
          const { subject, text } = writeSchedule(template, job, steps);
          const to = [...new Set([job.coordinatorEmail, job.clientEmail, job.clientMainEmail, job.clientPmEmail].map((a) => String(a ?? '').trim().toLowerCase()).filter((a) => /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(a)))];
          // The mailbox's own signature (typed on its Gmail connection) goes under the wording, as when a person writes.
          const signature = box.signature ? safeHtml(box.signature) : '';
          const html = `${text.split('\n\n').map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('')}${signature ? `<br>${signature}` : ''}`;
          const tokens = await app.refresh(await connectors.open(box.token_cipher));
          await app.draftSave(tokens, { to, subject, text, html });
          saved = true;
        }
        // The step is the reminder and the once-only marker; it is due today, so it shows on the Dashboard.
        await tx.query(
          `INSERT INTO project_tasks (company_id, project_id, title, due_date, date_kind, sort_order)
           VALUES ($1, $2, $3, $4, 'due', (SELECT COALESCE(max(sort_order), -1) + 1 FROM project_tasks WHERE project_id = $2))`,
          [job.companyId, job.id, STEP_TITLE, today],
        );
        await recordAudit(tx, { companyId: job.companyId, actorUserId: null, action: 'schedule_mail.drafted', target: job.name.slice(0, 200), detail: { draft: saved } });
        return saved;
      });
      if (made) drafted += 1;
    } catch {
      // One job (or one mailbox that needs connecting again) never stops the rest; it is tried again tomorrow within the catch-up week.
    }
  }
  return drafted;
}
