// src/worker.js
// Cloudflare Worker entry: the production wiring of Metivo. Connects the
// HTTP API (src/app.js) to the real database (Neon Postgres, through
// src/db/postgres.js) and the real login provider (WorkOS, through
// src/auth/routes.js).
//
// Configuration, set on the Worker (never committed):
//   DATABASE_URL       secret  Neon connection string for the table-owning role
//   WORKOS_API_KEY     secret  WorkOS API key (the staging environment's)
//   WORKOS_PRODUCTION_API_KEY    secret  the WorkOS production environment's API key. Used, with
//   WORKOS_PRODUCTION_CLIENT_ID  var     the production client id (wrangler.jsonc), only once BOTH are set: the move
//                              from staging (owner, 2026-12-22) then happens in one publish, with no moment where a key
//                              and a client id from different environments are paired, and removing the var goes back.
//   WORKOS_CLIENT_ID   var     WorkOS client id (a public identifier, not a secret; set in wrangler.jsonc).
//                              Settings are changed here or with Wrangler, never in the Cloudflare dashboard: a
//                              dashboard edit on 2026-12-07 put an old copy of the code live and dropped ten secrets.
//   RESEND_API_KEY     secret  Resend API key for outgoing email; without it
//                              no email is sent and links are shared by hand
//   EMAIL_FROM         var     optional sender address (src/services/email.js)
//   FILES              R2      private bucket for file contents (src/services/storage.js)
//   CONNECTIONS_KEY    secret  base64 of 32 random bytes; encrypts the tokens of
//                              connected services (src/services/connections.js)
//   APP_ORIGIN                     the live address (https://app.tecturainc.com), for links in the daily e-mails
//                                  that have no request to take it from (bid reminders to subcontractors)
//   OPEN_SIGNUP                    '1' lets anyone signed in make a new company; unset (the live site), people join
//                                  by invitation and only the platform admin makes companies
//   TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_VERIFY_SID  Twilio account and its Verify service: sign-in
//                                  codes by text (src/auth/text-codes.js); with TWILIO_FROM also text alerts
//   BREVO_API_KEY / BREVO_SMS_SENDER  secret key and sender number of Metivo's Brevo
//                              account, for text alerts (src/services/sms.js); without
//                              them no text is sent
//   DROPBOX_CLIENT_ID / DROPBOX_CLIENT_SECRET  secrets of Metivo's Dropbox app;
//                              without them Dropbox cannot be connected
//   MONDAY_CLIENT_ID / MONDAY_CLIENT_SECRET  secrets of Metivo's Monday.com app
//                              (boards:read only)
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET  secrets of Metivo's Google sign-in
//                              (Sheets read-only, Drive files it adds itself)
//   QUICKBOOKS_CLIENT_ID / QUICKBOOKS_CLIENT_SECRET  secrets of Metivo's own Intuit
//                              app (never Tobi's); QUICKBOOKS_ENV = "sandbox"
//                              while they are development keys
//
// Besides requests, the Worker runs once a day (triggers.crons in
// wrangler.jsonc, 16:00 UTC = morning in California): reminders and alerts,
// then the syncs (Google Sheets, QuickBooks, the Plaid bank and card feed,
// Google Calendar). A second cron every 15 minutes sends the crew checks and
// calendar reminders and reads Dropbox a few minutes at a time, because
// Cloudflare stops a scheduled run after 15 minutes.
//
// A database pool is opened per request and closed after the response,
// because a Worker cannot keep a connection alive between requests.

import { Pool } from '@neondatabase/serverless';
import { createApp } from './app.js';
import { createAuth } from './auth/routes.js';
import { createTextCodes } from './auth/text-codes.js';
import { createWorkos } from './auth/workos.js';
import { poolDb } from './db/postgres.js';
import { createConnectors } from './services/connections.js';
import { copyAll, pullAll as pullDropboxFolders } from './services/dropbox.js';
import { importAll } from './services/sheets.js';
import { runScheduleDrafts } from './services/schedulemail.js';
import { syncConnected } from './services/gcal.js';
import { createReader } from './services/receipts.js';
import { createMailer } from './services/email.js';
import { runReminders } from './services/invoices.js';
import { runBidReminders } from './services/bids.js';
import { bidInviteEmail } from './services/email.js';
import { companyMailer } from './services/companymail.js';
import { createTexter, runDailyTexts } from './services/sms.js';
import { runCrewChecks } from './services/crewcheck.js';
import { runReminders as runCalendarReminders } from './services/calendar.js';
import { syncAll } from './services/quickbooks.js';
import { createPlaid, syncAll as syncBankFeeds } from './services/plaid.js';
import { withSystem } from './db/tenant.js';
import { r2Storage } from './services/storage.js';

// Must match the second cron in wrangler.jsonc.
const CREW_CHECK_CRON = '*/15 * * * *';

export default {
  async fetch(request, env, ctx) {
    if (!env.DATABASE_URL) return new Response('Tectura is not configured.', { status: 503 });
    const db = poolDb(new Pool({ connectionString: env.DATABASE_URL }));
    try {
      const production = Boolean(env.WORKOS_PRODUCTION_API_KEY && env.WORKOS_PRODUCTION_CLIENT_ID);
      const workos = production
        ? createWorkos({ apiKey: env.WORKOS_PRODUCTION_API_KEY, clientId: env.WORKOS_PRODUCTION_CLIENT_ID })
        : createWorkos({ apiKey: env.WORKOS_API_KEY, clientId: env.WORKOS_CLIENT_ID });
      const textCodes = createTextCodes(env);
      const mailer = createMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM });
      // E-mailed sign-in codes go out like the company's other e-mails: its Gmail sending mailbox, else Resend.
      const auth = createAuth({ db, workos, textCodes, mailer: companyMailer({ db, connectors: createConnectors(env), mailer }) });
      const app = createApp({ db, resolveSession: auth.resolveSession, auth, textCodes, mailer, files: r2Storage(env.FILES), connectors: createConnectors(env), reader: createReader(env), texter: createTexter(env), openSignup: env.OPEN_SIGNUP === '1', plaid: createPlaid(env), resendWebhookSecret: env.RESEND_WEBHOOK_SECRET ?? '', invoiceLinkKey: env.CONNECTIONS_KEY ?? '', twilioAuthToken: env.TWILIO_AUTH_TOKEN ?? '' });
      return await app.fetch(request, env, ctx);
    } finally {
      ctx.waitUntil(db.end());
    }
  },

  async scheduled(event, env, ctx) {
    if (!env.DATABASE_URL) return;
    const db = poolDb(new Pool({ connectionString: env.DATABASE_URL }));
    // The 15-minute cron (wrangler.jsonc) sends the morning crew check (src/services/crewcheck.js) when a company's
    // chosen time comes round, and calendar reminders; everything below runs once a day on the other cron. A count only.
    if (event.cron === CREW_CHECK_CRON) {
      try {
        const sent = await runCrewChecks({ db, texter: createTexter(env) });
        if (sent) console.log(`Crew checks sent: ${sent}`);
        // Calendar reminders (src/services/calendar.js) whose time has come: by text, e-mail and onto Home. A count only.
        const reminded = await runCalendarReminders({ db, texter: createTexter(env), mailer: createMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM }), origin: env.APP_ORIGIN ?? '' });
        if (reminded) console.log(`Calendar reminders sent: ${reminded}`);
        // Dropbox runs here, a few minutes at a time, rather than in the daily run (owner, 2026-12-25): on Dec 25 the daily
        // syncs took 14 minutes and left Dropbox no time. Each run stops starting folders and files after 5 minutes, takes
        // the folders in random order and keeps no cursor for an unfinished folder, so the next run carries on; what
        // already came in is skipped. Linked folders first (so a file is not copied back), then Tectura's files out.
        const deadline = Date.now() + 5 * 60 * 1000;
        const pulled = await pullDropboxFolders({ db, connectors: createConnectors(env), files: r2Storage(env.FILES), deadline }).catch((err) => { console.error(`Files brought in from Dropbox: failed (${err?.message ?? err})`); return 0; });
        if (pulled) console.log(`Files brought in from Dropbox: ${pulled}`);
        const copied = await copyAll({ db, connectors: createConnectors(env), files: r2Storage(env.FILES), deadline }).catch((err) => { console.error(`Files copied to Dropbox: failed (${err?.message ?? err})`); return 0; });
        if (copied) console.log(`Files copied to Dropbox: ${copied}`);
      } finally {
        ctx.waitUntil(db.end());
      }
      return;
    }
    try {
      // From each company's own mailbox when it has chosen one, else by the fallback mailer.
      const reminded = await runReminders({ db, mailer: companyMailer({ db, connectors: createConnectors(env), mailer: createMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM }) }) });
      // A count only: never names, amounts or addresses in the logs.
      console.log(`Milestone reminders sent: ${reminded}`);
      // Subs whose bids are due within two days and who have not bid yet. A count only. APP_ORIGIN (wrangler.jsonc)
      // is the live address their link points at; a daily run has no request to take it from.
      if (env.APP_ORIGIN) console.log(`Bid reminders sent: ${await runBidReminders({ db, mailer: companyMailer({ db, connectors: createConnectors(env), mailer: createMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM }) }), origin: env.APP_ORIGIN, emailFor: bidInviteEmail })}`);
      // The calendar's text alerts (job starts, deliveries tomorrow, invoices still unpaid). A count only.
      console.log(`Text alerts sent: ${await runDailyTexts({ db, texter: createTexter(env) })}`);
      // The construction-schedule e-mail, drafted (never sent) for jobs six weeks from their construction date. A count only.
      console.log(`Schedule e-mails drafted: ${await runScheduleDrafts({ db, connectors: createConnectors(env) })}`);
      // Each step below runs on its own: one that fails is logged and the next still runs (step() below).
      // Cloudflare stops a daily run after 15 minutes. Dropbox is no longer here: it runs on the 15-minute cron above
      // (Dec 23 and 24, 2026: the Dropbox read ran out the clock and QuickBooks, the sheets and the bank feed never synced).
      const step = async (words, work) => {
        try { console.log(`${words}: ${await work()}`); } catch (err) { console.error(`${words}: failed (${err?.message ?? err})`); }
      };
      // Check registers kept in Google Sheets are read in daily too.
      await step('Checks read from Google Sheets', () => importAll({ db, connectors: createConnectors(env) }));
      // QuickBooks is read once a day as well, so the numbers are fresh without anyone pressing sync.
      await step('QuickBooks companies synced', () => syncAll({ db, connectors: createConnectors(env) }));
      // The bank feed (src/services/plaid.js): new bank and card transactions into Reconcile, matched like statements.
      await step('Bank feed lines added', () => syncBankFeeds({ db, plaid: createPlaid(env), connectors: createConnectors(env), withSystem }));
      // Google Calendar (src/services/gcal.js): everyone's dated steps written to their Tectura calendar. A count only.
      await step('Google Calendars synced', () => syncConnected({ db, connectors: createConnectors(env) }, null, env.APP_ORIGIN ?? ''));
    } finally {
      ctx.waitUntil(db.end());
    }
  },
};
