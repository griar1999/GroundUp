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
      `SELECT c.token_cipher FROM connections c
         JOIN memberships m ON m.company_id = c.company_id AND m.user_id = c.user_id AND m.status = 'active' AND m.role::text IN ('owner', 'office')
        WHERE c.company_id = $1 AND c.provider = 'gmail' AND c.user_id IS NOT NULL AND c.token_cipher IS NOT NULL AND c.settings->>'sendForCompany' = 'true'
        ORDER BY c.updated_at DESC LIMIT 1`,
      [companyId],
    ))).rows[0] ?? null;
  };

  return {
    // Whether any way of sending exists at all; ready() answers for one company.
    configured: mailer.configured || Boolean(gmail()),
    async ready(companyId) {
      return mailer.configured || Boolean(await chosen(companyId).catch(() => null));
    },
    /** Sends one message for a company: from its own mailbox when it has one, else by the fallback mailer. */
    async send(message, companyId = null) {
      const to = String(message?.to ?? '').trim().toLowerCase();
      if (!to) return false;
      try {
        const row = ADDRESS.test(to) ? await chosen(companyId) : null;
        if (row) {
          const app = gmail();
          const tokens = await app.refresh(await connectors.open(row.token_cipher));
          const replyTo = ADDRESS.test(String(message.replyTo ?? '').trim()) ? String(message.replyTo).trim() : '';
          await app.send(tokens, { to: [to], subject: oneLine(message.subject).slice(0, 200), text: String(message.text ?? ''), html: message.html || '', replyTo });
          return true;
        }
      } catch (err) {
        // The kind of failure only: never the address, subject or link.
        console.error(`Company mailbox did not send: ${err?.code ?? err?.name ?? 'error'}`);
      }
      return mailer.send(message);
    },
  };
}
