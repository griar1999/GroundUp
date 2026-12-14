// src/services/labor-splits.js
// Which jobs a crew paycheck with no job of its own was split across, for the Checks screen (public/app.js,
// GET /api/checks through src/services/checks.js listChecks). Read-only: reads labor_lines and projects with the
// company's own access (row-level security); writes nothing, and never changes what any report counts.
//
// Why: a crew member's check often pays days on several jobs, so it is filed under Labor with no job, and the memo
// lists the split ("220x7.76-6842 220x2.59-8166"). The labor sheet (labor_lines) already holds that pay one line per
// job, and job profit counts the sheet, not the check (src/services/ledger.js). The owner asked (2026-12-14) to see
// each such check against the jobs it paid instead of a red "No job".
//
// How a check is matched, deliberately strict so a wrong split is never shown:
//   * only checks filed under Labor, with no job, dated on or after the sheet's first line (before that the sheet
//     does not cover them);
//   * the sheet's lines paid within 3 days of the check, to a person whose name appears in the payee or the memo
//     (a crew lead's check can pay the whole crew), not already matched to an earlier check;
//   * some of those lines must add up to the check to the cent. If none do, no jobs are shown; the check is
//     still marked as covered by the labor sheet.
// Amounts are whole cents.

const DAY_MS = 86400000;
const MAX_LINES = 24;
const words = (text) => String(text ?? '').toLowerCase().match(/[a-z]{3,}/g) ?? [];
const daysApart = (a, b) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
export const isLaborCategory = (category) => /^labou?r\b/i.test(String(category ?? '').trim());

/** Lines (each { cents }) that add up exactly to target cents, earliest found, or null. */
function exactSubset(items, target) {
  const reach = new Map([[0, []]]);
  for (const it of items) {
    for (const [sum, picks] of [...reach]) {
      const next = sum + it.cents;
      if (next > target || reach.has(next)) continue;
      reach.set(next, [...picks, it]);
    }
    if (reach.has(target)) return reach.get(target);
  }
  return null;
}

/**
 * Adds laborSheet (true when the labor sheet covers the check's pay) and splitJobs ([{ projectId, name, cents }],
 * or null when no exact match) to each Labor check without a job. Other checks are returned unchanged.
 */
export async function addLaborSplits(tx, checks) {
  const wanted = checks.filter((c) => !c.projectId && !c.voided && isLaborCategory(c.category));
  if (wanted.length === 0) return checks;
  const lines = (await tx.query(
    `SELECT l.id, l.person, to_char(l.pay_date, 'YYYY-MM-DD') AS "payDate", to_char(l.work_date, 'YYYY-MM-DD') AS "workDate",
            round(l.paid_cents)::int AS cents, l.project_id AS "projectId", p.name AS "jobName"
       FROM labor_lines l LEFT JOIN projects p ON p.id = l.project_id
      ORDER BY l.pay_date, l.created_at`,
  )).rows;
  const start = lines.reduce((min, l) => (l.workDate && (!min || l.workDate < min) ? l.workDate : min), null);
  const used = new Set();
  const found = new Map();
  // Oldest first, so each sheet line goes to the first check that can use it.
  for (const c of [...wanted].sort((a, b) => a.checkDate.localeCompare(b.checkDate))) {
    if (!start || c.checkDate < start) continue;
    const names = new Set([...words(c.payee), ...words(c.description)]);
    const near = lines.filter((l) => l.payDate && l.projectId && !used.has(l.id) && daysApart(l.payDate, c.checkDate) <= 3 && words(l.person).some((w) => names.has(w)));
    const cents = Math.round(c.amountCents);
    const pick = near.length > 0 && near.length <= MAX_LINES ? exactSubset(near, cents) : null;
    let splitJobs = null;
    if (pick) {
      for (const l of pick) used.add(l.id);
      const byJob = new Map();
      for (const l of pick) {
        const j = byJob.get(l.projectId) ?? { projectId: l.projectId, name: l.jobName, cents: 0 };
        j.cents += l.cents;
        byJob.set(l.projectId, j);
      }
      splitJobs = [...byJob.values()].sort((a, b) => b.cents - a.cents);
    }
    found.set(c.id, { laborSheet: true, splitJobs });
  }
  return checks.map((c) => (found.has(c.id) ? { ...c, ...found.get(c.id) } : c));
}
