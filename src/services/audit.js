// src/services/audit.js
// Writes to and reads from the audit_log table: who did what, in which company.
// The table is append-only for the application (no UPDATE/DELETE grant), and
// only owners can read it. Record every change to money, access or settings.
// Never put secrets, tokens or full financial account numbers in `detail`.

/** Records one action. `tx` must be a withTenant or withSystem transaction. */
export async function recordAudit(tx, { companyId, actorUserId, action, target = '', detail = {} }) {
  await tx.query(
    'INSERT INTO audit_log (company_id, actor_user_id, action, target, detail) VALUES ($1, $2, $3, $4, $5::jsonb)',
    [companyId, actorUserId, action, target, JSON.stringify(detail)],
  );
}

/**
 * Whether this action on this target is the first in the last `minutes` (call it BEFORE recording the action). Used
 * to send at most one notification e-mail per private link in a while: someone holding a link can submit as often
 * as they like, and each submit is kept, but they cannot flood the company's inbox or use up its sending mailbox
 * (security review, 2026-12-10). Runs in the caller's (system) transaction.
 */
export async function firstInWhile(tx, { companyId, action, target, minutes = 15 }) {
  const seen = await tx.query(`SELECT 1 FROM audit_log WHERE company_id = $1 AND action = $2 AND target = $3 AND created_at > now() - make_interval(mins => $4) LIMIT 1`, [companyId, action, target, minutes]);
  return seen.rows.length === 0;
}

// E-mails a company sends to people outside it in a day (security review follow-up, 2026-12-10): bid invitations, RFI
// requests to engineers, subs' job links, submittal reviews, documents to sign and invoices. 200 a day is far more
// than a real company sends, and stops anyone using Tectura to mail strangers in bulk. Invitations to join a company
// have their own limit (members.js). Counted from the audit log, as the system: whoever sends may not read the log.
export const OUTBOUND_PER_DAY = 200;
const OUTBOUND_ACTIONS = ['bid.invited', 'rfi.sent', 'rfi.link', 'submittal.sent', 'document.sent', 'document.link_renewed', 'invoice.sent', 'payment.receipt_sent'];

/** How many outside e-mails the company has sent in the last 24 hours (a bid invitation to 12 subs counts 12). */
export async function outboundToday(sys, companyId) {
  const { rows } = await sys.query(
    `SELECT coalesce(sum(coalesce((detail->>'emails')::int, 1)), 0)::int AS n FROM audit_log
      WHERE company_id = $1 AND action = ANY($2) AND created_at > now() - interval '24 hours'`,
    [companyId, OUTBOUND_ACTIONS],
  );
  return rows[0].n;
}

/** Newest first. Row-level security returns nothing unless the caller is an owner. */
export async function listAudit(tx, { limit = 100 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const { rows } = await tx.query(
    `SELECT a.id, a.action, a.target, a.detail, a.created_at, u.full_name AS actor_name, u.email AS actor_email
       FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
      ORDER BY a.id DESC LIMIT $1`,
    [capped],
  );
  return rows;
}
