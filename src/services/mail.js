// src/services/mail.js
// E-mail history with a coordinator or a client, read from the signed-in
// person's own Gmail (the personal "gmail" connection, see
// src/services/connections.js). Serves /api/coordinators/:id/mail and
// /api/clients/:id/mail in src/app.js; shown on the E-mail tab of those
// profiles in public/app.js.
// Reads: connections (the caller's own Gmail tokens), coordinators, clients,
// client_contacts, projects. Writes nothing: messages are read from Gmail each
// time and never stored in Metivo.
//
// Privacy and security rules:
//   * Read-only (gmail.readonly), and only messages to or from the addresses
//     on that one profile are asked for.
//   * A mailbox is personal: each person sees only what their own connected
//     Gmail holds. Nobody reads a colleague's mailbox through Metivo.
//   * Only the subject, who it is from, the day and Gmail's own ids leave this
//     file. No message body is fetched.
//   * Only people who run jobs (projects.edit) reach these routes.

import { HttpError } from '../errors.js';
import { withSystem, withTenant } from '../db/tenant.js';

const MAX_MESSAGES = 20;
// What an address may look like before it goes into a Gmail search: no spaces, quotes or
// search operators, so a stored address can never widen the search.
const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,24}$/;

/** "Eddie Sample <eddie@example.com>" -> "Eddie Sample"; a bare address stays as it is. */
const fromName = (header) => {
  const text = String(header ?? '').trim();
  const named = text.match(/^"?([^"<]*?)"?\s*<[^>]*>$/);
  return (named?.[1] || text.replace(/[<>]/g, '')).trim().slice(0, 120);
};

/**
 * The newest messages between the signed-in person and these addresses.
 * `jobs` ([{ id, name }]) are the profile's jobs: a message whose subject
 * names one is tied to it.
 * @returns {{ connected: boolean, messages: Array }} connected is false when
 *   this person has not connected Gmail (or it must be connected again).
 */
async function mailWith({ db, connectors }, ctx, addresses, jobs) {
  const app = connectors.app('gmail');
  if (!app) return { connected: false, messages: [] };
  // The system path has no row-level security, so the company and the person are named here.
  const row = (await withSystem(db, (sys) => sys.query(
    `SELECT token_cipher FROM connections WHERE company_id = $1 AND provider = 'gmail' AND user_id = $2 AND token_cipher IS NOT NULL`,
    [ctx.companyId, ctx.userId],
  ))).rows[0];
  if (!row) return { connected: false, messages: [] };
  const wanted = [...new Set(addresses.map((a) => String(a ?? '').trim().toLowerCase()).filter((a) => ADDRESS.test(a)))].slice(0, 10);
  if (wanted.length === 0) return { connected: true, messages: [] };
  let found;
  try {
    const tokens = await app.refresh(await connectors.open(row.token_cipher));
    found = await app.messages(tokens, wanted, MAX_MESSAGES);
  } catch (err) {
    // Google no longer accepts the stored sign-in: the person connects again.
    if (err instanceof HttpError && err.code === 'connection_failed') return { connected: false, messages: [] };
    throw err;
  }
  // Longest job names first, so "UPS 66260" is not taken for "UPS 6626".
  const byLength = [...jobs].sort((a, b) => b.name.length - a.name.length);
  const messages = found.map((m) => {
    const subject = String(m.subject ?? '').slice(0, 300);
    const job = byLength.find((j) => j.name.length >= 3 && subject.toLowerCase().includes(j.name.toLowerCase()));
    return { id: m.id, threadId: m.threadId, subject, from: fromName(m.from), sent: m.sent, on: m.on, projectId: job?.id ?? null, jobName: job?.name ?? null };
  });
  return { connected: true, messages };
}

/** E-mail with one coordinator: their address, tied to the jobs they are on. */
export async function coordinatorMail(deps, ctx, id) {
  const { who, jobs } = await withTenant(deps.db, ctx, async (tx) => {
    const who = (await tx.query('SELECT email FROM coordinators WHERE id = $1', [id])).rows[0];
    if (!who) throw new HttpError(404, 'coordinator_not_found');
    return { who, jobs: (await tx.query('SELECT id, name FROM projects WHERE coordinator_id = $1', [id])).rows };
  });
  return mailWith(deps, ctx, [who.email], jobs);
}

/** E-mail with one client: its own, billing and contacts' addresses, tied to its jobs. */
export async function clientMail(deps, ctx, id) {
  const { addresses, jobs } = await withTenant(deps.db, ctx, async (tx) => {
    const client = (await tx.query('SELECT email, billing_email FROM clients WHERE id = $1', [id])).rows[0];
    if (!client) throw new HttpError(404, 'client_not_found');
    const contacts = (await tx.query('SELECT email FROM client_contacts WHERE client_id = $1', [id])).rows;
    return { addresses: [client.email, client.billing_email, ...contacts.map((k) => k.email)], jobs: (await tx.query('SELECT id, name FROM projects WHERE client_id = $1', [id])).rows };
  });
  return mailWith(deps, ctx, addresses, jobs);
}
