// src/services/companymail.js
// Sends Metivo's own e-mails (invitations, invoices, signing requests, the
// "it has been signed" note, milestone reminders) from the company's own
// mailbox when it has chosen one, so clients and crew see the company's
// address and replies come back to it. Wraps the Resend mailer
// (src/services/email.js), which stays the fallback. Created in src/app.js
// and src/worker.js; used wherever those e-mails are sent.
// Reads: connections (the chosen Gmail connection's sealed tokens),
// memberships (its owner must still be owner or office).
//
// Rules:
//   * The company's sending mailbox is a Gmail connection whose own person
//     switched on "Send Metivo's e-mails from this mailbox" (sendForCompany
//     in src/services/connections.js; only owner and office can). It is that
//     person's consent to their mailbox being used for the company's
//     automatic e-mails, and it ends when they switch it off, disconnect, or
//     stop being owner or office.
//   * Only sending is done with it. Nothing is read from the mailbox here.
//   * Like the Resend mailer, send() never throws and logs no addresses,
//     subjects or links: only that a send failed.

import { withSystem } from '../db/tenant.js';
import * as track from './emailtrack.js';

const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,180}\.[A-Za-z]{2,24}$/;
const oneLine = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ').trim();

/**
 * @param deps { db, connectors, mailer } mailer: the Resend mailer (the fallback)
 * @returns {{ configured: boolean, ready(companyId): Promise<boolean>, send(message, companyId?): Promise<boolean> }}
 */
export function companyMailer({ db, connectors, mailer }) {
  const gmail = () => connectors.app('gmail');

  /** The company's chosen sending mailbox (its sealed tokens), or null. The newest choice wins. */
  const chosen = async (companyId) => {
    if (!companyId || !gmail()) return null;
    return (await withSystem(db, (sys) => sys.query(
      `SELECT c.id, c.token_cipher, c.settings ? 'sendFailedAt' AS failed FROM connections c
         JOIN memberships m ON m.company_id = c.company_id AND m.user_id = c.user_id AND m.status = 'active' AND m.role::text IN ('owner', 'office')
        WHERE c.company_id = $1 AND c.provider = 'gmail' AND c.user_id IS NOT NULL AND c.token_cipher IS NOT NULL AND c.settings->>'sendForCompany' = 'true'
        ORDER BY c.updated_at DESC LIMIT 1`,
      [companyId],
    ))).rows[0] ?? null;
  };

  /** Notes (or clears) that this mailbox could not send the company's e-mails. Never stops a send. */
  const mark = (id, failed) => withSystem(db, (sys) => sys.query(
    failed ? "UPDATE connections SET settings = settings || jsonb_build_object('sendFailedAt', now()) WHERE id = $1" : "UPDATE connections SET settings = settings - 'sendFailedAt' WHERE id = $1",
    [id],
  )).catch(() => {});

  return {
    // Whether any way of sending exists at all; ready() answers for one company.
    configured: mailer.configured || Boolean(gmail()),
    async ready(companyId) {
      return mailer.configured || Boolean(await chosen(companyId).catch(() => null));
    },
    /**
     * Sends one message for a company: from its own mailbox when it has one, else by the fallback mailer. A client
     * email carries message.track ({ kind, projectId, refId, origin }): it is noted in email_log with an open image
     * added, and which way it went and that service's id are kept for its delivery report (src/services/emailtrack.js).
     * Tracking never stops an email: if noting it fails, it is sent untracked.
     */
    async send(message, companyId = null) {
      const to = String(message?.to ?? '').trim().toLowerCase();
      if (!to) return false;
      const traced = message.track && /^https?:\/\/[^/\s]+$/.test(String(message.track.origin ?? '')) ? await track.start(db, companyId, { ...message, to }).catch(() => null) : null;
      const html = traced ? track.withPixel(message.html, `${message.track.origin}/api/public/open/${traced}`) : message.html;
      let lastRow = null;
      const done = (result) => (traced ? track.finish(db, traced, result).catch(() => {}) : null);
      try {
        const row = ADDRESS.test(to) ? await chosen(companyId) : null;
        lastRow = row;
        if (row) {
          const app = gmail();
          const tokens = await app.refresh(await connectors.open(row.token_cipher));
          const replyTo = ADDRESS.test(String(message.replyTo ?? '').trim()) ? String(message.replyTo).trim() : '';
          const sent = await app.send(tokens, { to: [to], subject: oneLine(message.subject).slice(0, 200), text: String(message.text ?? ''), html: html || '', replyTo });
          await done({ ok: true, provider: 'gmail', providerId: sent?.id ?? null });
          if (row.failed) await mark(row.id, false);
          return true;
        }
      } catch (err) {
        // The kind of failure only (and Google's error code, when it gave one): never the address, subject or link.
        console.error(`Company mailbox did not send: ${err?.code ?? err?.name ?? 'error'}${err?.reason ? ` (${err.reason})` : ''}`);
        // Noted on the connection, so Settings → Gmail tells the owner to connect it again (connectionScreen).
        if (lastRow) await mark(lastRow.id, true);
      }
      const { track: _t, ...plain } = message;
      const result = mailer.deliver ? await mailer.deliver({ ...plain, html }) : { ok: await mailer.send({ ...plain, html }), id: null };
      await done({ ok: result.ok, provider: 'resend', providerId: result.id });
      return result.ok;
    },
  };
}
