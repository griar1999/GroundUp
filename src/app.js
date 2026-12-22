// src/app.js
// The Metivo HTTP API. Builds a Hono app from two injected pieces:
//   db              database handle (see src/db/tenant.js for its shape)
//   resolveSession  async (Request) => { subject, email, name, mfa } | null
//                   Verifies the login provider's session. Tests pass a fake;
//                   production uses createAuth() from src/auth/routes.js.
//   auth            optional; createAuth() result. When given, its sign-in
//                   routes (/auth/login, /auth/callback, /auth/logout) are
//                   mounted next to the API.
//
// Request flow for company routes:
//   1. resolveSession    -> 401 if not signed in
//   2. two-factor check  -> 403 unless the session was verified with 2FA
//   3. membership lookup -> picks the company and role from OUR database
//   4. permission check  -> 403 unless the role or an owner's grant allows it
//   5. withTenant        -> runs the handler locked to that company
// Step 3 also refuses routes of a module the company's plan lacks or its
// owner switched off (src/modules.js). /api/admin is the Metivo admin's.
//
// Security decisions:
//   * Identity, company and role never come from request headers or bodies.
//     X-Company-Id only chooses among companies the person already belongs to.
//   * Two-factor is mandatory for every user, crew included. There is no
//     opt-out path in this file on purpose.
//   * State-changing requests from another website are rejected (Origin check)
//     because the session is expected to travel in a cookie.

import { Hono } from 'hono';
import { withTenant, withSystem } from './db/tenant.js';
import * as bankFeed from './services/plaid.js';
import * as accounting from './services/accounting.js';
import { HttpError } from './errors.js';
import { effectivePermissions } from './permissions.js';
import { getCompany, loadIdentity, signUpCompany, updateCompany, saveLogo, removeLogo, readLogo, MAX_LOGO_BYTES } from './services/companies.js';
import * as members from './services/members.js';
import * as gcal from './services/gcal.js';
import * as settings from './services/settings.js';
import * as projects from './services/projects.js';
import * as money from './services/project-money.js';
import * as documents from './services/documents.js';
import * as attachments from './services/attachments.js';
import * as checks from './services/checks.js';
import * as plans from './services/plans.js';
import * as templates from './services/templates.js';
import * as invoices from './services/invoices.js';
import * as clients from './services/clients.js';
import * as internalDocs from './services/internaldocs.js';
import * as coordinators from './services/coordinators.js';
import * as mail from './services/mail.js';
import * as mailbox from './services/mailbox.js';
import { companyMailer } from './services/companymail.js';
import * as emailtrack from './services/emailtrack.js';
import * as sms from './services/sms.js';
import * as crewcheck from './services/crewcheck.js';
import * as subpay from './services/subpay.js';
import * as calendar from './services/calendar.js';
import * as maildates from './services/maildates.js';
import * as bankAccounts from './services/bankaccounts.js';
import * as companyInvites from './services/company-invites.js';
import * as folders from './services/files.js';
import * as connections from './services/connections.js';
import * as quickbooks from './services/quickbooks.js';
import * as dropbox from './services/dropbox.js';
import * as jobFiles from './services/jobfiles.js';
import * as monday from './services/monday.js';
import * as sheets from './services/sheets.js';
import * as reconcile from './services/reconcile.js';
import * as estimates from './services/estimates.js';
import * as priceBook from './services/price-book.js';
import * as budget from './services/budget.js';
import * as subs from './services/subs.js';
import * as bids from './services/bids.js';
import * as reports from './services/reports.js';
import * as ledger from './services/ledger.js';
import { jobCostsData } from './services/job-costs.js';
import * as receipts from './services/receipts.js';
import * as supplierCategories from './services/supplier-categories.js';
import { moduleForPath } from './modules.js';
import { createMailer, invitationEmail, signingEmail, changesEmail, bidInviteEmail, bidInEmail, signedEmail, rfiEngineerEmail, rfiLinkEmail, rfiAnsweredEmail, rfiInEmail, submittalReviewEmail, submittalDecisionEmail, submittalInEmail } from './services/email.js';
import * as submittals from './services/submittals.js';
import * as planSheets from './services/plan-sheets.js';
import { outboundToday, OUTBOUND_PER_DAY, recordAudit } from './services/audit.js';
import { recentSignIn } from './auth/sessions.js';
import * as rfis from './services/rfis.js';
import { listAudit } from './services/audit.js';
import { memoryStorage } from './services/storage.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A malformed id can never match a row, so answer 404 without asking the database. */
/** "Jan 7": a calendar day as a text message shows it. */
const textDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function idParam(c, notFoundCode) {
  const id = c.req.param('id');
  if (!UUID.test(id)) throw new HttpError(404, notFoundCode);
  return id;
}

async function jsonBody(c) {
  try {
    const body = await c.req.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // fall through to the error below
  }
  throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object.');
}

// files: where file contents are kept (src/services/storage.js); memory unless given.
export function createApp({ db, resolveSession, auth, textCodes = null, mailer: fallbackMailer = createMailer(), files = memoryStorage(), connectors = connections.createConnectors(), texter = sms.createTexter(), reader = receipts.createReader(), openSignup = true, plaid = null, resendWebhookSecret = '', invoiceLinkKey = '', twilioAuthToken = '' }) {
  // Text alerts (src/services/sms.js). text() never throws and never holds up what caused it for long:
  // the thing that happened is already saved when it is called.
  const text = (companyId, kind, about) => sms.notify({ db, texter }, companyId, kind, about);
  // Metivo's own e-mails go out from the company's chosen mailbox when it has one (src/services/companymail.js).
  const mailer = companyMailer({ db, connectors, mailer: fallbackMailer });
  const app = new Hono();
  // Links in emails point back at the address this request came in on.
  const originOf = (c) => new URL(c.req.url).origin;

  // Every API answer, public ones included (penetration test, 2026-12-10): the browser must not guess another type
  // than the one sent (nosniff), and an answer is not kept by any cache unless its route chose a caching rule itself
  // (a company logo does), since most answers hold one company's private data.
  app.use('/api/*', async (c, next) => {
    await next();
    try {
      c.res.headers.set('X-Content-Type-Options', 'nosniff');
      if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store');
    } catch { /* a response whose headers cannot change keeps its own */ }
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.code, message: err.message }, err.status);
    // The kind of failure and where (ids and link secrets in the path blanked), never the whole error: a database error's detail can quote the row it rejected
    // (names, e-mail addresses, amounts), and logs are kept by the hosting service.
    console.error(`Unhandled ${c.req.method} ${new URL(c.req.url).pathname.replace(/[0-9a-f-]{16,}/gi, ':id')}: ${err?.name ?? 'Error'}${err?.code ? ` ${err.code}` : ''}${err?.constraint ? ` (${err.constraint})` : ''}: ${String(err?.message ?? '').split('\n')[0].slice(0, 200)}`);
    return c.json({ error: 'internal_error', message: 'Something went wrong.' }, 500);
  });

  // Sign-in routes live outside /api because they must work before a session
  // exists. They enforce the two-factor rule themselves before creating one.
  auth?.mount(app);

  // --- Signing links (the client; no login) -----------------------------------
  // Registered before the sign-in check below on purpose: the client who signs
  // a contract has no Metivo account. The 64-character secret in the link is
  // the only key, and each handler can reach only the one document it names
  // (src/services/documents.js). Nothing here trusts a cookie, so there is no
  // session for another site to ride on; answers are never cached.
  const pdf = (c, file) => {
    // The name is the company's own text; keep only characters that are safe in a header.
    const name = (file.fileName || 'document.pdf').replace(/[^\w. -]/g, '_');
    return c.body(file.bytes, 200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${name}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  };
  const noStore = (c, data) => {
    c.header('Cache-Control', 'no-store');
    return c.json(data);
  };

  app.get('/api/public/sign/:token', async (c) => noStore(c, await documents.publicView(db, c.req.param('token'))));

  app.get('/api/public/sign/:token/file', async (c) => pdf(c, await documents.publicFile(db, c.req.param('token'))));
  // The logo of the company that sent the document, on the signing page; the secret link is the key, as for the
  // document itself. Only a PNG or JPEG is ever stored (src/services/companies.js), and it is served as exactly that.
  app.get('/api/public/sign/:token/logo', async (c) => {
    const companyId = await documents.companyOfToken(db, c.req.param('token'));
    const logo = companyId && await readLogo((sql, args) => db.transaction((sys) => sys.query(sql, args)), files, companyId);
    if (!logo) throw new HttpError(404, 'logo_not_found');
    return new Response(logo.bytes, { headers: { 'content-type': logo.mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' } });
  });

  app.post('/api/public/sign/:token', async (c) => {
    const body = await jsonBody(c);
    const { view, notify } = await documents.publicSign(
      db,
      c.req.param('token'),
      { name: body.name, strokes: body.strokes, agree: body.agree },
      // Kept with the signature as evidence of where it was made. The
      // address comes from Cloudflare, not from anything the page sends.
      { ip: c.req.header('cf-connecting-ip') ?? '', userAgent: c.req.header('user-agent') ?? '' },
    );
    // Tell the sender it is signed. Best effort: the signature is already saved.
    await mailer.send(signedEmail({ ...notify, link: `${originOf(c)}/#/jobs/${notify.projectId}/docs/${notify.documentId}` }), notify.companyId);
    return noStore(c, view);
  });

  // The client asks for changes to a proposal instead of approving it (src/services/documents.js).
  app.post('/api/public/sign/:token/changes', async (c) => {
    const body = await jsonBody(c);
    const { view, notify } = await documents.publicRequestChanges(db, c.req.param('token'), { message: body.message });
    // Tell the sender. Best effort: the request is already saved.
    if (notify.to) await mailer.send(changesEmail({ ...notify, link: `${originOf(c)}/#/jobs/${notify.projectId}` }), notify.companyId);
    return noStore(c, view);
  });

  // A subcontractor's bid page (src/services/bids.js): the same kind of private link, limited to one invite.
  // A secure internal document's 7-day link (src/services/internaldocs.js openLink): the file itself, never cached.
  app.get('/api/public/internal-doc/:token', async (c) => sendFile(c, await internalDocs.openLink(db, c.req.param('token'), files)));
  app.get('/api/public/bid/:token', async (c) => noStore(c, await bids.publicView(db, c.req.param('token'))));
  app.get('/api/public/bid/:token/files/:fileId', async (c) => {
    const f = await bids.publicFile(db, c.req.param('token'), c.req.param('fileId'), files);
    return c.body(f.bytes, 200, { 'Content-Type': f.mime, 'Content-Disposition': `attachment; filename="${f.fileName.replace(/[^\w. -]/g, '_')}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  });
  app.post('/api/public/bid/:token', async (c) => {
    const body = await jsonBody(c);
    const got = await bids.publicSubmit(db, c.req.param('token'), body);
    // Tell whoever set up the trade's bids. Best effort: the bid is already saved.
    if (got.creatorEmail) await mailer.send(bidInEmail({ to: got.creatorEmail, subName: got.subName, trade: got.trade, jobName: got.jobName, total: `$${(got.totalCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`, link: `${originOf(c)}/#/jobs/${got.projectId}` }), got.companyId);
    return noStore(c, { ok: true });
  });
  app.post('/api/public/bid/:token/decline', async (c) => {
    await bids.publicDecline(db, c.req.param('token'));
    return noStore(c, { ok: true });
  });

  // RFIs (src/services/rfis.js): the engineer's answer page (one RFI per link) and the sub's RFI page (one job and
  // sub per link). Each tells the person who set it up when something comes in; best effort, the work is saved.
  app.get('/api/public/rfi/:token', async (c) => noStore(c, await rfis.engineerView(db, c.req.param('token'))));
  app.get('/api/public/rfi/:token/files/:fileId', async (c) => {
    const f = await rfis.engineerFile(db, c.req.param('token'), c.req.param('fileId'), files);
    return c.body(f.bytes, 200, { 'Content-Type': f.mime, 'Content-Disposition': `attachment; filename="${f.fileName.replace(/[^\w. -]/g, '_')}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  });
  app.post('/api/public/rfi/:token', async (c) => {
    const got = await rfis.engineerAnswer(db, c.req.param('token'), await jsonBody(c));
    if (got.creatorEmail) await mailer.send(rfiInEmail({ to: got.creatorEmail, what: 'Engineer answered', label: got.label, subject: got.subject, jobName: got.jobName, link: `${originOf(c)}/#/jobs/${got.projectId}` }), got.companyId);
    return noStore(c, { ok: true });
  });
  app.get('/api/public/rfi-ask/:token', async (c) => noStore(c, await rfis.subView(db, c.req.param('token'))));
  app.post('/api/public/rfi-ask/:token', async (c) => {
    const got = await rfis.subAsk(db, c.req.param('token'), await jsonBody(c));
    await mailer.send(rfiInEmail({ to: got.creatorEmail, what: `New RFI from ${got.subName}`, label: got.label, subject: got.subject, jobName: got.jobName, link: `${originOf(c)}/#/jobs/${got.projectId}` }), got.companyId);
    return noStore(c, { ok: true, label: got.label });
  });

  // Submittals (src/services/submittals.js): the reviewer's page (one submittal's latest package per link) and the
  // sub's uploads on their job link. Packages are PDFs of at most 25 MB, sent as the raw request body.
  const packageBody = async (c) => {
    if (Number(c.req.header('content-length') ?? 0) > submittals.MAX_PACKAGE_BYTES) throw new HttpError(400, 'invalid_submittal', 'A package can be up to 25 MB. Split a larger one into parts.');
    return { fileName: c.req.query('name') ?? '', notes: c.req.query('notes') ?? '', bytes: new Uint8Array(await c.req.arrayBuffer()) };
  };
  // A revision number in an address: plain digits only (0 to 99), so "0x0", " 0" or "1e1" never stand for a revision.
  const revParam = (c) => { const v = c.req.param('rev'); if (!/^\d{1,2}$/.test(v)) throw new HttpError(404, 'revision_not_found'); return Number(v); };
  const pdfDownload = (c, f) => c.body(f.bytes, 200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${f.fileName.replace(/[^\w. -]/g, '_')}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  app.get('/api/public/submittal/:token', async (c) => noStore(c, await submittals.reviewerView(db, c.req.param('token'))));
  app.get('/api/public/submittal/:token/file', async (c) => pdfDownload(c, await submittals.reviewerFile(db, c.req.param('token'), files)));
  app.post('/api/public/submittal/:token', async (c) => {
    const got = await submittals.reviewerDecide(db, c.req.param('token'), await jsonBody(c));
    if (got.creatorEmail) await mailer.send(submittalInEmail({ to: got.creatorEmail, what: `Reviewed (${got.decision})`, label: got.label, title: got.title, jobName: got.jobName, link: `${originOf(c)}/#/jobs/${got.projectId}` }), got.companyId);
    return noStore(c, { ok: true });
  });
  app.get('/api/public/rfi-ask/:token/submittals', async (c) => noStore(c, await submittals.subList(db, c.req.param('token'))));
  app.post('/api/public/rfi-ask/:token/submittals/:id', async (c) => {
    const got = await submittals.subUpload(db, c.req.param('token'), c.req.param('id'), await packageBody(c), files);
    await mailer.send(submittalInEmail({ to: got.creatorEmail, what: `Package in from ${got.subName} (Rev ${got.rev})`, label: got.label, title: got.title, jobName: got.jobName, link: `${originOf(c)}/#/jobs/${got.projectId}` }), got.companyId);
    return noStore(c, { ok: true, rev: got.rev });
  });
  app.get('/api/public/rfi-ask/:token/submittals/:id/files/:rev', async (c) => pdfDownload(c, await submittals.subFile(db, c.req.param('token'), c.req.param('id'), revParam(c), files)));

  // The client's invoice page: the same kind of private link, read-only.
  // Works for 60 days from the last send, paid or not (then 410 invoice_link_expired); a cancelled link is a plain 404.
  app.get('/api/public/invoice/:token', async (c) => noStore(c, await invoices.publicView(db, c.req.param('token'))));
  // The logo of the company that sent the invoice. The secret link is the key, as for the invoice itself;
  // only a PNG or JPEG is ever stored (src/services/companies.js), and it is served as exactly that.
  app.get('/api/public/invoice/:token/logo', async (c) => {
    const companyId = await invoices.companyOfToken(db, c.req.param('token'));
    const logo = companyId && await readLogo((sql, args) => db.transaction((sys) => sys.query(sql, args)), files, companyId);
    if (!logo) throw new HttpError(404, 'logo_not_found');
    return new Response(logo.bytes, { headers: { 'content-type': logo.mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' } });
  });

  // --- Email tracking (src/services/emailtrack.js; owner, 2026-12-16) -------------------------------------------------
  // The open image in a tracked email: counted, then a 1x1 GIF. No sign-in (it is loaded by the reader's mail app),
  // never cached, and the same answer whatever the id, so it tells nothing about which emails exist.
  app.get('/api/public/open/:id', async (c) => {
    await emailtrack.opened(db, String(c.req.param('id')).replace(/\.gif$/, '')).catch(() => {});
    return new Response(emailtrack.PIXEL, { headers: { 'content-type': 'image/gif', 'cache-control': 'no-store, max-age=0', 'x-content-type-options': 'nosniff' } });
  });
  // Resend's delivery reports (delivered, bounced, opened). Server to server, so outside the signed-in part; only a
  // call signed with RESEND_WEBHOOK_SECRET (a Worker secret) changes anything.
  app.post('/api/public/resend-events', async (c) => {
    const body = await c.req.text();
    if (body.length > 100_000 || !(await emailtrack.genuine(resendWebhookSecret, c.req.raw.headers, body))) throw new HttpError(401, 'not_signed');
    let event = null;
    try { event = JSON.parse(body); } catch { throw new HttpError(400, 'invalid_event'); }
    await emailtrack.resendEvent(db, event);
    return c.json({ ok: true });
  });

  // Texts that come back to Tectura's Twilio number (its Messaging webhook points here): a foreman's answer to the
  // morning crew check (src/services/crewcheck.js). Server to server, so outside the signed-in part; only a request
  // signed with TWILIO_AUTH_TOKEN (a Worker secret) is read. Answers with TwiML: a short thank-you, or nothing.
  app.post('/api/public/sms-in', async (c) => {
    const text = await c.req.text();
    if (text.length > 20_000) throw new HttpError(413, 'too_large');
    const params = new URLSearchParams(text);
    if (!(await crewcheck.genuineTwilio(twilioAuthToken, c.req.url, params, c.req.header('x-twilio-signature') ?? ''))) throw new HttpError(401, 'not_signed');
    const reply = await crewcheck.receiveReply({ db, from: params.get('From'), body: params.get('Body') });
    const xml = reply ? `<Response><Message>${reply.replace(/[<>&]/g, '')}</Message></Response>` : '<Response/>';
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>${xml}`, { headers: { 'content-type': 'text/xml', 'cache-control': 'no-store' } });
  });

  app.use('/api/*', async (c, next) => {
    // Cross-site request forgery guard. Browsers send Origin on cross-site
    // POST/PATCH/DELETE; if it names a different host, refuse.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const origin = c.req.header('origin');
      if (origin && new URL(origin).host !== new URL(c.req.url).host) {
        throw new HttpError(403, 'cross_site_request');
      }
    }
    const session = await resolveSession(c.req.raw);
    if (!session) throw new HttpError(401, 'not_signed_in');
    if (session.mfa !== true) {
      throw new HttpError(403, 'two_factor_required', 'Two-factor sign-in is required.');
    }
    c.set('session', session);
    await next();
    // API responses carry company data; never let a shared cache keep them. The one exception is a photo preview the
    // caller was just allowed to see: it never changes, so their own browser alone ("private") may keep it for 30 days,
    // which is what makes the Files grid load at once on the next visit.
    if (!(c.res.status === 200 && /^\/api\/files\/[^/]+\/thumb$/.test(c.req.path))) c.header('Cache-Control', 'no-store');
  });

  // Resolves the company context for a request, or throws.
  async function tenantContext(c) {
    const { user, memberships } = await loadIdentity(db, c.get('session'));
    if (!user || memberships.length === 0) throw new HttpError(403, 'no_company', 'You are not a member of any company yet.');
    const requested = c.req.header('x-company-id');
    const membership = requested
      ? memberships.find((m) => m.companyId === requested)
      : memberships.length === 1
        ? memberships[0]
        : null;
    if (!membership) {
      throw new HttpError(requested ? 403 : 409, requested ? 'not_a_member' : 'company_required');
    }
    // A module the plan lacks, or the owner switched off, is refused here so
    // every route of that module is covered in one place (src/modules.js).
    // The path is decoded first, as the router decodes it: otherwise /api/project-mone%79 would reach a route this check never matched.
    const rawPath = new URL(c.req.url).pathname;
    let path = rawPath;
    try { path = decodeURIComponent(rawPath); } catch { /* a malformed escape matches no route anyway */ }
    const needed = moduleForPath(path);
    if (needed && !membership.modules.includes(needed)) {
      throw new HttpError(403, 'module_off', 'This is not switched on for your company.');
    }
    return {
      companyId: membership.companyId,
      userId: user.id,
      role: membership.role,
      companyName: membership.companyName,
      permissions: effectivePermissions(membership.role, membership.grants, membership.jobScope),
      // 'assigned' limits a crew member to the jobs they are on (0012).
      jobScope: membership.jobScope,
      // What the company has switched on (not part of the database context).
      modules: membership.modules,
      // The company's admin account (0080).
      companyAdmin: membership.companyAdmin === true,
    };
  }

  /** Wraps a handler with steps 3 to 5 of the request flow in the file header. */
  // `permission` may be a list: any one of them is enough.
  const tenant = (permission, handler) => async (c) => {
    const ctx = await tenantContext(c);
    if (![permission].flat().some((p) => ctx.permissions.includes(p))) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const result = await withTenant(db, ctx, (tx) => handler(c, tx, ctx));
    // What a handler left to do once its changes are saved (a text alert): it cannot undo them.
    await c.get('after')?.();
    return result === undefined ? c.body(null, 204) : c.json(result);
  };

  // --- Before a company context exists -------------------------------------

  // Tectura is used by one company: people join by invitation, so making a new company is refused unless the
  // server was started with openSignup (local runs and tests), the person is the platform admin, or the admin
  // invited this person to start one (src/services/company-invites.js; matched on their confirmed e-mail and used
  // up by signUpCompany, so it makes one company only).
  app.post('/api/signup', async (c) => {
    const session = c.get('session');
    const free = openSignup || (await loadIdentity(db, session)).user?.isPlatformAdmin === true;
    const fromInvite = !free && Boolean(await companyInvites.pendingCompanyInvite(db, session.email));
    if (!free && !fromInvite) {
      throw new HttpError(403, 'signup_closed', "Ask your company's owner to invite you.");
    }
    const body = await jsonBody(c);
    // Named fields only: nothing else from the request body reaches the service.
    const { company, role } = await signUpCompany(db, session, {
      fromInvite,
      companyName: body.companyName,
      phone: body.phone,
      addressLine: body.addressLine,
      city: body.city,
      region: body.region,
      postalCode: body.postalCode,
      licenseNumber: body.licenseNumber,
      trade: body.trade,
    });
    return c.json({ company, role }, 201);
  });

  app.post('/api/invitations/accept', async (c) => {
    const body = await jsonBody(c);
    return c.json(await members.acceptInvitation(db, c.get('session'), body.token, body.invitationId ?? null));
  });
  // The signed-in person's own pending invitations (by their confirmed e-mail), for the "Almost there" screen.
  app.get('/api/invitations/mine', async (c) => c.json(await members.invitationsForMe(db, c.get('session'))));

  // Who am I, which companies am I in, and what may I do in the current one.
  // Works for a signed-in person with no company so the screens can route them
  // to signup or to an invitation.
  app.get('/api/me', async (c) => {
    const session = c.get('session');
    const { user, memberships } = await loadIdentity(db, session);
    const requested = c.req.header('x-company-id');
    const current = (requested && memberships.find((m) => m.companyId === requested)) || (memberships.length === 1 ? memberships[0] : null);
    const out = {
      // From the verified sign-in session, so the screens can say who is signed
      // in even before the person has a company (user is null until then).
      signedInAs: { email: session.email, name: session.name ?? '' },
      user: user ? { id: user.id, email: user.email, fullName: user.full_name } : null,
      // True only for the Metivo admin; the admin routes check it again.
      admin: user?.isPlatformAdmin === true,
      // Whether this person may make a new company (see POST /api/signup); otherwise they wait for an invitation.
      canCreateCompany: openSignup || user?.isPlatformAdmin === true || Boolean(await companyInvites.pendingCompanyInvite(db, session.email)),
      memberships,
      current: current ? { ...current, permissions: effectivePermissions(current.role, current.grants, current.jobScope) } : null,
      // Whether this person has confirmed a sign-in phone (users.signin_mobile, 0062). Crew who came in on their
      // password alone are asked to confirm one (POST /api/me/phone/send and /check); the number on their Team
      // profile is offered first.
      phoneConfirmed: user ? Boolean((await withSystem(db, (tx) => tx.query('SELECT signin_mobile FROM users WHERE id = $1', [user.id]))).rows[0]?.signin_mobile) : false,
      phoneOnProfile: user && current ? (await withSystem(db, (tx) => tx.query("SELECT mobile FROM memberships WHERE user_id = $1 AND company_id = $2 AND status = 'active'", [user.id, current.companyId]))).rows[0]?.mobile ?? '' : '',
    };
    // Asked only where texting works and for roles that may come in without a second step (crew, PMs, guests).
    out.phoneAsk = Boolean(textCodes?.configured && current && !out.phoneConfirmed && !['owner', 'office'].includes(current.role));
    return c.json(out);
  });

  // --- Confirming one's own sign-in phone (crew first, owner 2026-12-11) ----------------
  // Someone who came in without a second step (src/auth/routes.js secondStepRequired) confirms their mobile here:
  // a code is texted (Twilio Verify) and typed back. Once confirmed it is their sign-in number. To change it later
  // (Security screen, body { change: true }) they must have signed in within the last 10 minutes and prove the new
  // number the same way, so a browser left signed in cannot move the codes elsewhere; an owner can also reset it
  // (POST /api/members/:id/reset-sign-in-phone). Sends are limited to 5 an hour per person (audit phone.code_sent).
  const ownPhone = async (c, change = false) => {
    const { user } = await loadIdentity(db, c.get('session'));
    if (!user) throw new HttpError(403, 'no_company', 'Join your company first.');
    const row = (await withSystem(db, (tx) => tx.query('SELECT signin_mobile FROM users WHERE id = $1', [user.id]))).rows[0];
    if (row?.signin_mobile && !change) throw new HttpError(409, 'phone_confirmed', 'Your sign-in phone is already confirmed. Change it under Security.');
    if (change && !recentSignIn(c.get('session'))) throw new HttpError(403, 'sign_in_again', 'For your safety, sign out and back in, then change your number within 10 minutes.');
    return user;
  };
  const phoneIn = (value) => {
    const to = sms.e164(value);
    if (!to) throw new HttpError(400, 'invalid_mobile', 'Enter a US mobile number, like (661) 555-0100.');
    return to;
  };
  app.post('/api/me/phone/send', async (c) => {
    const body = await jsonBody(c);
    const user = await ownPhone(c, body.change === true);
    const to = phoneIn(body.mobile);
    if (!textCodes?.configured) throw new HttpError(503, 'texting_off', 'Texting is not set up for Tectura yet.');
    const recent = (await withSystem(db, (tx) => tx.query("SELECT count(*)::int AS n FROM audit_log WHERE actor_user_id = $1 AND action = 'phone.code_sent' AND created_at > now() - interval '1 hour'", [user.id]))).rows[0].n;
    if (recent >= 5) throw new HttpError(429, 'too_many_codes', 'That is 5 codes this hour. Wait a while and try again.');
    const companyId = (await loadIdentity(db, c.get('session'))).memberships[0]?.companyId ?? null;
    if (!(await textCodes.start(to))) {
      const code = textCodes.lastError?.();
      throw new HttpError(503, 'code_not_sent', code === 21608
        ? `The code could not be texted: your company's texting account may only text numbers it has verified. Ask your company owner. (Twilio reference: ${code})`
        : `The code could not be texted.${Number.isInteger(code) ? ` (Twilio reference: ${code})` : ''} Try again in a minute.`);
    }
    if (companyId) await withSystem(db, (tx) => recordAudit(tx, { companyId, actorUserId: user.id, action: 'phone.code_sent', target: user.email ?? '' }));
    return c.json({ sent: true, last: to.slice(-2) });
  });
  app.post('/api/me/phone/check', async (c) => {
    const body = await jsonBody(c);
    const change = body.change === true;
    const user = await ownPhone(c, change);
    const to = phoneIn(body.mobile);
    const answer = textCodes?.configured ? await textCodes.check(to, String(body.code ?? '').trim()) : 'wrong';
    if (answer === 'expired') throw new HttpError(400, 'code_expired', 'That code can no longer be used. Text yourself a new one.');
    if (answer !== 'approved') throw new HttpError(400, 'code_wrong', 'That code is not right. Check the text and try again.');
    await withSystem(db, async (tx) => {
      if (change) await tx.query('UPDATE users SET signin_mobile = $2 WHERE id = $1', [user.id, to]);
      else await tx.query("UPDATE users SET signin_mobile = $2 WHERE id = $1 AND signin_mobile = ''", [user.id, to]);
      // The confirmed number also becomes their Team profile mobile where none was on file.
      await tx.query("UPDATE memberships SET mobile = $2 WHERE user_id = $1 AND status = 'active' AND mobile = ''", [user.id, to]);
      const companyId = (await tx.query("SELECT company_id FROM memberships WHERE user_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1", [user.id])).rows[0]?.company_id;
      if (companyId) await recordAudit(tx, { companyId, actorUserId: user.id, action: change ? 'phone.changed' : 'phone.confirmed', target: user.email ?? '' });
    });
    return c.json({ confirmed: true });
  });

  // --- Metivo admin (plans and companies) -------------------------------------
  // Not a company role: users.is_platform_admin, set by hand in the database.
  // Everyone else gets 404 so the routes do not even confirm they exist.
  // These cross companies, so they run with withSystem; src/services/plans.js
  // returns names, plans and counts only, never a client's own data.
  const admin = (handler) => async (c) => {
    const { user } = await loadIdentity(db, c.get('session'));
    if (user?.isPlatformAdmin !== true) throw new HttpError(404, 'not_found');
    return c.json(await withSystem(db, (tx) => handler(c, tx, user)));
  };

  app.get('/api/admin/companies', admin((c, tx) => plans.adminListCompanies(tx)));

  // One-time "start your own company" invitations (src/services/company-invites.js). The admin shares the sign-up
  // page link with the person; nothing is e-mailed from here.
  app.get('/api/admin/company-invites', admin((c, tx) => companyInvites.listCompanyInvites(tx)));
  app.post('/api/admin/company-invites', admin(async (c, tx, user) => {
    const body = await jsonBody(c);
    const made = await companyInvites.createCompanyInvite(tx, user.id, { email: body.email, mobile: body.mobile });
    return { ...made, link: `${originOf(c)}/auth/signup` };
  }));
  app.delete('/api/admin/company-invites/:id', admin(async (c, tx) => {
    await companyInvites.revokeCompanyInvite(tx, idParam(c, 'invitation_not_found'));
    return { ok: true };
  }));

  app.patch('/api/admin/companies/:id', admin(async (c, tx, user) => {
    const body = await jsonBody(c);
    if (!UUID.test(String(body.planId ?? ''))) throw new HttpError(400, 'invalid_plan');
    return plans.adminSetCompanyPlan(tx, user.id, idParam(c, 'company_not_found'), body.planId);
  }));

  app.get('/api/admin/plans', admin((c, tx) => plans.listPlans(tx)));

  app.patch('/api/admin/plans/:id', admin(async (c, tx) => {
    const body = await jsonBody(c);
    return plans.adminUpdatePlan(tx, idParam(c, 'plan_not_found'), { name: body.name, priceCents: body.priceCents, modules: body.modules, isDefault: body.isDefault });
  }));

  // --- Modules (a company's own switches) -------------------------------------
  // Anyone who manages settings can see the card; only an owner can switch.

  app.get('/api/modules', tenant('settings.manage', (c, tx) => plans.companyModules(tx)));

  app.put('/api/modules/:key', tenant('billing.manage', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return plans.setModule(tx, ctx, c.req.param('key'), body.on);
  }));

  // --- Members and invitations ---------------------------------------------

  app.get('/api/members', tenant('members.view', async (c, tx, ctx) => members.withProfile(tx, ctx, await members.withPay(tx, ctx, await members.listMembers(tx)))));
  // Date of birth and address (0079): people who manage the team only.
  app.put('/api/members/:id/profile', tenant('members.manage', async (c, tx, ctx) => members.setMemberProfile(tx, ctx, idParam(c, 'member_not_found'), await jsonBody(c))));
  // A member's pay (migration 0076): people who may change money and manage the team.
  app.put('/api/members/:id/pay', tenant('financials.edit', async (c, tx, ctx) => {
    if (!ctx.permissions.includes('members.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return members.setMemberPay(tx, ctx, idParam(c, 'member_not_found'), await jsonBody(c));
  }));
  app.get('/api/members/:id/jobs', tenant('members.manage', (c, tx) => members.memberJobs(tx, idParam(c, 'member_not_found'))));
  // Text alerts: which ones the company has on (owner and office), and the texts sent about a job.
  app.get('/api/settings/texts', tenant('settings.manage', (c, tx) => sms.getAlerts(tx, texter)));
  app.put('/api/settings/texts', tenant('settings.manage', async (c, tx) => sms.saveAlerts(tx, await jsonBody(c), texter)));
  app.get('/api/projects/:id/texts', tenant('projects.edit', (c, tx) => sms.jobTexts(tx, idParam(c, 'project_not_found'))));
  // The morning crew check (src/services/crewcheck.js): the routine under Settings, and the answers on each job.
  app.get('/api/crew-check', tenant('settings.manage', (c, tx) => crewcheck.getCheck(tx, texter)));
  app.put('/api/crew-check', tenant('settings.manage', async (c, tx) => crewcheck.saveCheck(tx, await jsonBody(c), texter)));
  app.get('/api/projects/:id/crew-answers', tenant('projects.edit', (c, tx) => crewcheck.jobAnswers(tx, idParam(c, 'project_not_found'))));

  // An owner clears a member's sign-in phone (owner, 2026-12-11, as Tobi's owner reset): for someone locked out
  // because their number changed. Crew then come in on their password and confirm a phone again; owners and
  // office people get their code at the number on their Team profile.
  app.post('/api/members/:id/reset-sign-in-phone', async (c) => {
    const ctx = await tenantContext(c);
    if (ctx.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only an owner can reset a sign-in phone.');
    // Found with the owner's own access (row-level security keeps it to their company), then changed as the system:
    // the application role may not write users.signin_mobile (0062). One after the other, never nested.
    const member = await withTenant(db, ctx, async (tx) => (await tx.query('SELECT m.user_id, u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.id = $1', [idParam(c, 'member_not_found')])).rows[0]);
    if (!member) throw new HttpError(404, 'member_not_found');
    await withSystem(db, async (sys) => {
      await sys.query("UPDATE users SET signin_mobile = '' WHERE id = $1", [member.user_id]);
      await recordAudit(sys, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'member.sign_in_phone_reset', target: member.email ?? '' });
    });
    return c.json({ reset: true });
  });

  // A member set to disabled also loses their Gmail and Google Calendar connections to this company (connections.dropMemberMail), done as
  // the system once the change is saved, never inside the company's transaction.
  app.patch('/api/members/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('members.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const body = await jsonBody(c);
    // A rename alone (the member page's Name field) is its own change: the name is on the person, not the membership.
    if (body.name !== undefined) {
      await members.renameMember(db, ctx, idParam(c, 'member_not_found'), body.name);
      const { name: _n, ...rest } = body;
      if (Object.keys(rest).length === 0) return c.json({ renamed: true });
    }
    const member = await withTenant(db, ctx, (tx) => members.updateMember(tx, ctx, idParam(c, 'member_not_found'), {
      role: body.role,
      status: body.status,
      title: body.title,
      grants: body.grants,
      jobScope: body.jobScope,
      mobile: body.mobile,
      smsOk: body.smsOk,
    }));
    if (member.status === 'disabled') {
      const revoke = await withSystem(db, (sys) => connections.dropMemberMail(sys, { companyId: ctx.companyId, userId: member.userId, actorUserId: ctx.userId }, connectors));
      if (revoke) await revoke();
    }
    return c.json(member);
  });

  // Remove from company (owner, 2026-12-22): the membership goes, and their Gmail link with it, as when disabled.
  app.delete('/api/members/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('members.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const userId = await withTenant(db, ctx, (tx) => members.removeMember(tx, ctx, idParam(c, 'member_not_found')));
    const revoke = await withSystem(db, (sys) => connections.dropMemberMail(sys, { companyId: ctx.companyId, userId, actorUserId: ctx.userId }, connectors));
    if (revoke) await revoke();
    return c.json({ removed: true });
  });

  app.get('/api/invitations', tenant('members.manage', (c, tx) => members.listInvitations(tx)));

  // Emails are sent after the database work is saved, so these routes do the
  // tenant steps themselves. `emailed` tells the screen whether a message went
  // out; the link is returned either way so it can still be shared by hand.
  const tenantThen = (permission, work, afterSaved) => async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes(permission)) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const saved = await withTenant(db, ctx, (tx) => work(c, tx, ctx));
    // afterSaved answers whether the e-mail went, or an object of such flags ({ emailed, texted }).
    const sent = await afterSaved(c, ctx, saved);
    return c.json({ ...saved, ...(sent && typeof sent === 'object' ? sent : { emailed: sent }) });
  };

  // The daily limit on e-mails to people outside the company (audit.js outboundToday): checked before a route that
  // sends one does its work, as the system, outside the request's own transaction. `howMany` is the number of
  // e-mails the request would send (a bid invitation names several subs).
  const outboundCapped = (howMany, handler) => async (c) => {
    const ctx = await tenantContext(c);
    const n = typeof howMany === 'function' ? await howMany(c) : howMany;
    const sent = await withSystem(db, (sys) => outboundToday(sys, ctx.companyId));
    if (sent + n > OUTBOUND_PER_DAY) throw new HttpError(429, 'too_many_emails', `That is the most e-mails to people outside the company for one day (${OUTBOUND_PER_DAY}). Send the rest tomorrow.`);
    return handler(c);
  };

  // An invitation goes by e-mail and, when it has a mobile number and a texting service is set up (TWILIO_FROM),
  // by text too. Sign-in codes use Twilio Verify and need no number of our own, but a text with a link does. The
  // 30-a-day invitation limit (members.js underDailyLimit, new and re-sent together) also caps these texts. Neither
  // failure stops the other.
  const sendInvitation = async (c, ctx, inv) => {
    const link = `${originOf(c)}/invite?token=${inv.token}`;
    const inviter = c.get('session').name ?? '';
    const emailed = await mailer.send(invitationEmail({ to: inv.email, companyName: ctx.companyName, inviterName: inviter, link, days: members.INVITATION_DAYS }), ctx.companyId);
    let texted = false;
    // Texts go only to US and Canadian numbers (+1): a text to a premium-rate number abroad is the usual way texting
    // is abused for money ("SMS pumping"); the e-mail still goes to anyone.
    const to = sms.e164(inv.mobile);
    if (to && to.startsWith('+1') && texter.configured) {
      const who = String(inviter).replace(/\s+/g, ' ').trim().slice(0, 60) || String(ctx.companyName).slice(0, 60);
      const body = `${who} invited you to join ${String(ctx.companyName).slice(0, 60)} on Tectura. Sign up with ${inv.email} here: ${link} (works for ${members.INVITATION_DAYS} days)${texter.optOutLine ? ' Reply STOP to opt out, HELP for help. Msg & data rates may apply.' : ''}`;
      const sent = await texter.send(to, body);
      texted = sent.ok;
      // The number and the link are never logged: only that the text failed and the service's code.
      if (!sent.ok) console.error(`Invitation text not sent: ${sent.code}`);
    }
    return { emailed, texted };
  };

  app.post('/api/invitations', tenantThen(
    'members.manage',
    async (c, tx, ctx) => {
      const body = await jsonBody(c);
      return members.createInvitation(tx, ctx, { email: body.email, mobile: body.mobile, role: body.role, jobScope: body.jobScope, projectId: body.projectId });
    },
    sendInvitation,
  ));

  // Sends a pending invitation again, with a new link (the old one stops working).
  app.post('/api/invitations/:id/resend', tenantThen(
    'members.manage',
    (c, tx, ctx) => members.resendInvitation(tx, ctx, idParam(c, 'invitation_not_found')),
    sendInvitation,
  ));

  app.delete('/api/invitations/:id', tenant('members.manage', async (c, tx, ctx) => {
    await members.revokeInvitation(tx, ctx, idParam(c, 'invitation_not_found'));
  }));

  // --- Jobs (the board) --------------------------------------------------------
  // Everyone in the company can read jobs; changing them needs projects.edit.
  // Request bodies are passed to the service as named fields only.

  // ?stage=bid or lost lists bids (0056); without it, jobs.
  app.get('/api/projects', tenant('projects.view', (c, tx) => projects.listProjects(tx, { archived: c.req.query('archived') === '1', stage: c.req.query('stage') ?? 'job' })));
  // The Bids screen: open (or lost) bids with their estimate, proposal and sub-bid summary (money people see amounts).
  app.get('/api/bids', tenant('projects.view', (c, tx, ctx) => bids.listBids(tx, ctx, { lost: c.req.query('lost') === '1' })));
  app.post('/api/projects/:id/won', tenant('projects.edit', (c, tx, ctx) => projects.winBid(tx, ctx, idParam(c, 'project_not_found'))));
  app.post('/api/projects/:id/lost', tenant('projects.edit', async (c, tx, ctx) => projects.loseBid(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.post('/api/projects/:id/reopen', tenant('projects.edit', (c, tx, ctx) => projects.reopenBid(tx, ctx, idParam(c, 'project_not_found'))));

  app.get('/api/schedule', tenant('projects.view', (c, tx) => projects.listSchedule(tx)));
  // Google Calendar, both ways (src/services/gcal.js): the person's own Google events for the week on Jobs > Calendar,
  // and, after the answer has gone back, their dated steps written to their Tectura calendar in Google.
  app.get('/api/calendar/google', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const out = await gcal.googleEvents({ db, connectors }, ctx, c.req.query('from'), c.req.query('to'));
    if (out.connected) await afterAnswer(c, gcal.syncSteps({ db, connectors }, ctx, originOf(c)).catch((err) => console.error(`Google Calendar sync failed: ${err?.code ?? err?.name ?? 'error'}`)));
    return noStore(c, out);
  });

  // The calendar (src/services/calendar.js): every dated thing in Tectura the person may see, their own events and
  // their reminders. Changes to events copy to everyone's Google calendar afterwards (calendarsAfter, below).
  // Calendar's "Find dates in my email" (src/services/maildates.js): the person's own Gmail, people who run jobs (as
  // Mail), read by the AI reader under its daily cap. Suggestions only; adding one is POST /api/calendar/events.
  app.post('/api/calendar/find-in-mail', async (c) => {
    const ctx = await mailPerson(c);
    if (!reader?.findDates || !reader.configured) throw new HttpError(409, 'reader_off', 'The AI helper is not set up yet.');
    const today = sms.pacificDay(new Date());
    return c.json(await maildates.findMailDates({ db, connectors }, ctx, {
      today,
      read: (input) => receipts.readCapped((fn) => withSystem(db, fn), reader, ctx.companyId, null, 'text/plain', () => reader.findDates(input)),
    }));
  });
  app.get('/api/calendar', tenant('projects.view', (c, tx, ctx) => calendar.calendarItems(tx, ctx, c.req.query('from'), c.req.query('to'), { today: sms.pacificDay(new Date()) })));
  app.post('/api/calendar/events', tenant('projects.view', async (c, tx, ctx) => { const out = await calendar.addEvent(tx, ctx, await jsonBody(c)); calendarsAfter(c, ctx.companyId); return out; }));
  app.patch('/api/calendar/events/:id', tenant('projects.view', async (c, tx, ctx) => { const out = await calendar.updateEvent(tx, ctx, c.req.param('id'), await jsonBody(c)); calendarsAfter(c, ctx.companyId); return out; }));
  app.delete('/api/calendar/events/:id', tenant('projects.view', async (c, tx, ctx) => { await calendar.deleteEvent(tx, c.req.param('id')); calendarsAfter(c, ctx.companyId); }));
  app.put('/api/calendar/reminders', tenant('projects.view', async (c, tx, ctx) => { const body = await jsonBody(c); const out = await calendar.setReminders(tx, ctx, body.key, body.reminders); calendarsAfter(c, ctx.companyId); return out; }));
  app.get('/api/reminders', tenant('projects.view', (c, tx) => calendar.dueReminders(tx)));
  app.post('/api/reminders/:id/dismiss', tenant('projects.view', (c, tx) => calendar.dismissReminder(tx, c.req.param('id'))));

  // The Dashboard and Reports screens add these rows up themselves. Money is a
  // separate call so people without financials.view never receive it.
  app.get('/api/reports/work', tenant('projects.view', (c, tx) => reports.workData(tx)));
  app.get('/api/reports/money', tenant('financials.view', (c, tx) => reports.moneyData(tx)));
  // --- Receipts and the items on them (src/services/receipts.js) ---------------------
  // Money, like checks: financials.view to read, financials.edit to read a photo or save a receipt.
  // A picture's kind is told from its own first bytes, never from a name or a declared type.
  const pictureKind = (b) => (b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0x47 && b[1] === 0x49 ? 'image/gif' : b[0] === 0x52 && b[8] === 0x57 ? 'image/webp' : b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 ? 'application/pdf' : '');
  app.get('/api/supplier-receipts/reader', tenant('projects.view', async (c, tx, ctx) => ({
    configured: reader.configured,
    // The markup is the company's pricing: only people who see money are told it.
    ...(ctx.permissions.includes('financials.view') ? { markupPercent: (await tx.query('SELECT markup_percent::float8 AS m FROM companies')).rows[0]?.m ?? 10 } : {}),
  })));
  // Both scan routes go through the daily spending cap (receipts.readCapped): each read costs money on Metivo's Anthropic account.
  // Reads a new photo (the picture's raw bytes). Nothing is stored: the answer is a draft for the person to check.
  // Anyone on the company may send one in (crew photograph receipts on site); what they may save is decided below.
  // Neither scan runs inside the request's database transaction: the read takes seconds, and the cap's own
  // bookkeeping is written by the server (as the system role) before and after it.
  app.post('/api/supplier-receipts/scan', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    if (Number(c.req.header('content-length') ?? 0) > receipts.MAX_RECEIPT_BYTES) throw new HttpError(400, 'invalid_receipt', 'The picture can be up to 5 MB.');
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await receipts.readCapped((fn) => withSystem(db, fn), reader, ctx.companyId, bytes, pictureKind(bytes)));
  });
  // Reads a photo already attached to a cost or a check (found under the person's own access first).
  app.post('/api/attachments/:id/scan', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const file = await withTenant(db, ctx, (tx) => attachments.getAttachmentFile(tx, idParam(c, 'attachment_not_found'), files));
    return c.json(await receipts.readCapped((fn) => withSystem(db, fn), reader, ctx.companyId, file.bytes, pictureKind(file.bytes)));
  });
  // Saves a checked receipt. With newCost (a receipt photographed for a job) the cost is added first and the photo attached to it.
  // Two kinds of sender:
  //   * someone who may change money: saved with their own access, linked to whatever cost, check or photo they name;
  //   * anyone else who can see the job (crew): only a new cost on that job. They may not write money, so once
  //     row-level security has confirmed they can see the job, the server writes the cost, photo and receipt for
  //     them and marks the receipt for review. They get nothing back but "saved": no amounts, no other costs.
  // "reimbursement": the sender paid out of pocket; the cost then says they paid, whatever was typed.
  app.post('/api/supplier-receipts', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const body = await jsonBody(c);
    const trusted = ctx.permissions.includes('financials.edit');
    const reimbursement = body.reimbursement === true;
    const save = async (tx, link) => {
      if (body.newCost && link.projectId) {
        const sender = reimbursement ? (await tx.query('SELECT full_name FROM users WHERE id = $1', [ctx.userId])).rows[0]?.full_name : null;
        const cost = await money.addCost(tx, ctx, link.projectId, { description: body.supplier, amountCents: body.totalCents, paidBy: sender || body.newCost.paidBy, costDate: body.date });
        link.costId = cost.id;
        if (body.fileBase64) link.attachmentId = (await attachments.addAttachment(tx, ctx, link.projectId, { ownerKind: 'cost', ownerId: cost.id, fileName: body.fileName, fileBase64: body.fileBase64 }, files)).id;
      }
      return receipts.saveReceipt(tx, ctx, { supplier: body.supplier, date: body.date, totalCents: body.totalCents, taxCents: body.taxCents, lines: body.lines }, link, { review: !trusted, reimbursement });
    };
    if (trusted) return c.json(await withTenant(db, ctx, (tx) => save(tx, { projectId: body.projectId ?? null, costId: body.costId ?? null, checkId: body.checkId ?? null, attachmentId: body.attachmentId ?? null })));
    if (!body.newCost || typeof body.projectId !== 'string') throw new HttpError(403, 'forbidden', 'Choose the job this receipt is for.');
    // This path writes money on behalf of someone who may not, so it is kept narrow:
    //   * the company's own people only (an outside collaborator invited to one job cannot add costs to it);
    //   * one receipt up to $10,000 (a larger one is for the office to enter);
    //   * at most 40 a day per person, so a stolen or careless login cannot flood a job's costs.
    if (ctx.role === 'guest') throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    if (!(Number(body.totalCents) <= receipts.CREW_RECEIPT_MAX_CENTS)) throw new HttpError(400, 'invalid_receipt', 'A receipt over $10,000 is entered by the office.');
    const sentToday = (await withSystem(db, (sys) => sys.query("SELECT count(*)::int AS n FROM receipts WHERE company_id = $1 AND created_by = $2 AND created_at > now() - interval '24 hours'", [ctx.companyId, ctx.userId]))).rows[0].n;
    if (sentToday >= receipts.CREW_RECEIPTS_A_DAY) throw new HttpError(429, 'too_many_receipts', 'That is the most receipts one person can send in a day. Ask the office to enter the rest.');
    const visible = await withTenant(db, ctx, async (tx) => (await tx.query('SELECT id FROM projects WHERE id = $1 AND archived_at IS NULL', [body.projectId])).rows[0]);
    if (!visible) throw new HttpError(404, 'project_not_found');
    await withSystem(db, (sys) => save(sys, { projectId: visible.id }));
    return c.json({ saved: true, needsReview: true });
  });
  // Receipts sent in by crew, for an owner or the office to look over; one tap marks one reviewed.
  // The Money section's bookkeeping views (src/services/accounting.js): the overview on Needs you, and the Deposits
  // and Month-end views on Statement.
  app.get('/api/money/overview', tenant('financials.view', (c, tx) => accounting.overview(tx)));
  app.get('/api/money/deposits', tenant('financials.view', (c, tx) => accounting.deposits(tx)));
  app.get('/api/money/month-end', tenant('financials.view', (c, tx) => accounting.monthEnd(tx, c.req.query('month'))));
  app.get('/api/supplier-receipts/review', tenant('financials.view', (c, tx) => receipts.toReview(tx)));
  app.post('/api/supplier-receipts/:id/reviewed', tenant('financials.edit', async (c, tx, ctx) => { await receipts.markReviewed(tx, ctx, idParam(c, 'receipt_not_found')); }));
  app.delete('/api/supplier-receipts/:id', tenant('financials.edit', async (c, tx, ctx) => { await receipts.deleteReceipt(tx, ctx, idParam(c, 'receipt_not_found')); }));
  app.get('/api/projects/:id/receipt-items', tenant('financials.view', (c, tx) => receipts.jobReceipts(tx, idParam(c, 'project_not_found'))));
  // The Items directory and the Suppliers list, built from the receipts (and the card ledger's merchants).
  app.get('/api/items', tenant('financials.view', (c, tx) => receipts.directory(tx)));
  // Move a supplier to a category (Hotels, Permit Fees...); an empty category puts it back to the automatic one.
  app.put('/api/suppliers/category', tenant('financials.edit', async (c, tx, ctx) => supplierCategories.setCategory(tx, ctx, await jsonBody(c))));

  // All money out, each payment counted once (src/services/ledger.js): the Money out screen.
  app.get('/api/reports/money-out', tenant('financials.view', (c, tx) => ledger.moneyOut(tx)));
  // Possible duplicates a person cleared as "not a duplicate" (0066): listed, added from a flagged pair, undone.
  app.get('/api/money/reviews', tenant('financials.view', (c, tx) => ledger.listReviews(tx)));
  app.post('/api/money/reviews', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return ledger.addReview(tx, ctx, { pair: body.pair, note: body.note });
  }));
  app.delete('/api/money/reviews/:id', tenant('financials.edit', async (c, tx, ctx) => {
    await ledger.removeReview(tx, ctx, idParam(c, 'review_not_found'));
  }));
  // Per job: billed, collected, and the money out by source, counted once (src/services/job-costs.js): Money > Job costs.
  app.get('/api/reports/job-costs', tenant('financials.view', (c, tx) => jobCostsData(tx)));

  app.get('/api/projects/:id', tenant('projects.view', (c, tx) => projects.getProject(tx, idParam(c, 'project_not_found'))));

  const projectFields = (body) => ({
    jobNumber: body.jobNumber,
    name: body.name,
    clientName: body.clientName,
    address: body.address,
    city: body.city,
    state: body.state,
    zip: body.zip,
    clientPm: body.clientPm,
    clientPmPhone: body.clientPmPhone,
    clientPhone: body.clientPhone,
    clientEmail: body.clientEmail,
    clientPmEmail: body.clientPmEmail,
    coordinatorName: body.coordinatorName,
    // The client's Corp/Mailing address typed on the job form; saved on the client (clients.js saveJobClientAddress).
    mailingAddress: body.mailingAddress,
    groupId: body.groupId,
    phaseId: body.phaseId,
    typeId: body.typeId,
    signatureStatusId: body.signatureStatusId,
    startDate: body.startDate,
    endDate: body.endDate,
    walkthroughDate: body.walkthroughDate,
    awardedOn: body.awardedOn,
    notes: body.notes,
    hiddenTabs: body.hiddenTabs,
    archived: body.archived,
  });

  // The board's queue, set by dragging jobs up and down.
  app.put('/api/projects/order', tenant('projects.edit', async (c, tx, ctx) => {
    await projects.setOrder(tx, ctx, (await jsonBody(c)).ids);
    return { ok: true };
  }));
  app.post('/api/projects', tenant('projects.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return projects.createProject(tx, ctx, { ...projectFields(body), stage: body.stage === 'bid' ? 'bid' : undefined });
  }));

  app.patch('/api/projects/:id', tenant('projects.edit', async (c, tx, ctx) => {
    const id = idParam(c, 'project_not_found');
    const fields = projectFields(await jsonBody(c));
    const before = fields.startDate !== undefined ? (await tx.query(`SELECT to_char(start_date, 'YYYY-MM-DD') AS day FROM projects WHERE id = $1`, [id])).rows[0]?.day ?? null : null;
    const saved = await projects.updateProject(tx, ctx, id, fields);
    // A construction date that was set or moved: the client is told (once per date).
    if (fields.startDate !== undefined && saved.startDate && saved.startDate !== before) c.set('after', () => text(ctx.companyId, 'schedule_set', { projectId: id, occasion: saved.startDate }));
    return saved;
  }));

  app.post('/api/projects/:id/tasks', tenant('projects.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    const task = await projects.addTask(tx, ctx, idParam(c, 'project_not_found'), { title: body.title, dueDate: body.dueDate, dueTime: body.dueTime, assigneeId: body.assigneeId });
    if (task?.dueDate && sms.isDelivery(task.title)) c.set('after', () => text(ctx.companyId, 'delivery_scheduled', { projectId: c.req.param('id'), values: { step: task.title, date: textDay(task.dueDate) }, occasion: `${task.id}:${task.dueDate}` }));
    return task;
  }));

  // Checking a step off can raise an invoice (Invoicing module). The person
  // doing it is often a project manager who may not see money, so the tick
  // is saved with their own access first, and the invoice is then raised by
  // the server for their company. A failure there never undoes the tick.
  // Work that may finish after the answer has gone back (waitUntil on Workers); run at once where there is none (tests).
  const afterAnswer = (c, work) => {
    let later = null;
    try { later = c.executionCtx; } catch { later = null; }
    if (later?.waitUntil) later.waitUntil(work); else return work;
    return null;
  };
  /** Syncs the company's connected Google Calendars after a step changed (src/services/gcal.js), once the answer has gone. */
  const calendarsAfter = (c, companyId) => connectors.app('gcal')
    ? afterAnswer(c, gcal.syncConnected({ db, connectors }, companyId, originOf(c)).catch(() => {}))
    : null;
  app.patch('/api/tasks/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const body = await jsonBody(c);
    const id = idParam(c, 'task_not_found');
    const { task, step } = await withTenant(db, ctx, async (tx) => {
      // A delivered order ticks its step too, so it counts as a tick here.
      const before = (body.isDone === true || body.orderStatus === 'delivered') && ctx.modules.includes('invoicing') ? await invoices.stepOfTask(tx, id) : null;
      const task = await projects.updateTask(tx, id, { title: body.title, isDone: body.isDone, dueDate: body.dueDate, dueTime: body.dueTime, orderStatus: body.orderStatus, dateKind: body.dateKind, assigneeId: body.assigneeId });
      // A delivery given a date (or a new date): the client is told, once per date.
      const delivery = body.dueDate && task.dueDate && !task.isDone && sms.isDelivery(task.title) ? (await tx.query('SELECT project_id AS "projectId" FROM project_tasks WHERE id = $1', [id])).rows[0] : null;
      return { task, step: before && !before.wasDone ? before : null, delivery };
    }).then(async (saved) => {
      if (saved.delivery) await text(ctx.companyId, 'delivery_scheduled', { projectId: saved.delivery.projectId, values: { step: saved.task.title, date: textDay(saved.task.dueDate) }, occasion: `${id}:${saved.task.dueDate}` });
      return saved;
    });
    if (step) {
      try {
        const raised = await withSystem(db, (sys) => invoices.raiseForStep(sys, ctx, { projectId: step.projectId, stepTitle: task.title }));
        if (raised.mode === 'auto') for (const invoice of raised.invoices) await invoices.sendAndEmail(invoiceTools(c), ctx, invoice.id);
      } catch (err) {
        console.error(`Invoice not raised: ${err?.name ?? 'error'}`);
      }
    }
    // A step's day, time, name or done-ness shows in Google Calendar: everyone who connected theirs is brought up to date.
    if (['dueDate', 'dueTime', 'title', 'isDone', 'dateKind'].some((key) => body[key] !== undefined)) await calendarsAfter(c, ctx.companyId);
    return c.json(task);
  });

  app.delete('/api/tasks/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    await withTenant(db, ctx, (tx) => projects.deleteTask(tx, idParam(c, 'task_not_found')));
    await calendarsAfter(c, ctx.companyId);
    return c.body(null, 204);
  });

  // Who is on a job. Everyone who can see the job can see its crew; putting
  // people on or taking them off needs projects.edit.
  app.get('/api/projects/:id/crew', tenant('projects.view', (c, tx) => projects.listCrew(tx, idParam(c, 'project_not_found'))));

  app.put('/api/projects/:id/crew/:userId', tenant('projects.edit', async (c, tx, ctx) => {
    if (!UUID.test(c.req.param('userId'))) throw new HttpError(404, 'member_not_found');
    await projects.assign(tx, ctx, idParam(c, 'project_not_found'), c.req.param('userId'));
    // After the save: the person put on the job is told by text (when they take texts).
    c.set('after', () => text(ctx.companyId, 'crew_assigned', { projectId: c.req.param('id'), userIds: [c.req.param('userId')], subIds: [] }));
  }));

  app.delete('/api/projects/:id/crew/:userId', tenant('projects.edit', async (c, tx, ctx) => {
    if (!UUID.test(c.req.param('userId'))) throw new HttpError(404, 'member_not_found');
    await projects.unassign(tx, ctx, idParam(c, 'project_not_found'), c.req.param('userId'));
  }));

  // --- Job money (owner-only unless granted) ----------------------------------
  // Kept on its own routes so the job routes above never carry money.

  app.get('/api/project-money', tenant('financials.view', (c, tx) => money.listMoney(tx)));

  app.get('/api/projects/:id/money', tenant('financials.view', (c, tx) => money.getMoney(tx, idParam(c, 'project_not_found'))));

  app.put('/api/projects/:id/money', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return money.setMoney(tx, ctx, idParam(c, 'project_not_found'), {
      contractAmountCents: body.contractAmountCents,
      paymentStatusId: body.paymentStatusId,
    });
  }));

  // Payments (the bills on a job) and costs: same permissions as the rest of
  // the money. Named fields only reach the service.
  app.get('/api/projects/:id/payments', tenant('financials.view', (c, tx) => money.listPayments(tx, idParam(c, 'project_not_found'))));

  app.post('/api/projects/:id/payments', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return money.addPayment(tx, ctx, idParam(c, 'project_not_found'), { title: body.title, amountCents: body.amountCents, changeOrder: body.changeOrder ?? false, receiptLineIds: body.receiptLineIds, markupPercent: body.markupPercent });
  }));

  // Money received from the client, recorded against the job's payment lines.
  app.get('/api/projects/:id/receipts', tenant('financials.view', (c, tx) => money.listReceipts(tx, idParam(c, 'project_not_found'))));

  app.post('/api/projects/:id/receipts', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    const receipt = await money.recordReceipt(tx, ctx, idParam(c, 'project_not_found'), {
      amountCents: body.amountCents,
      receivedOn: body.receivedOn,
      method: body.method,
      reference: body.reference,
      paymentId: body.paymentId,
    });
    // The client is thanked by text, once per payment recorded.
    c.set('after', () => text(ctx.companyId, 'payment_received', { projectId: c.req.param('id'), occasion: String(receipt?.id ?? receipt?.receipt?.id ?? Date.now()) }));
    return receipt;
  }));

  app.delete('/api/receipts/:id', tenant('financials.edit', async (c, tx, ctx) => {
    await money.deleteReceipt(tx, ctx, idParam(c, 'receipt_not_found'));
  }));

  // Fills in the job's payments from its contract and the company's milestones. The body is optional: a job that
  // already has lines sends { replaceIds } (its unbilled lines the milestones take the place of; may be empty).
  app.post('/api/projects/:id/payments/from-milestones', tenant('financials.edit', async (c, tx, ctx) => {
    // An empty body is allowed (a job with no lines of its own); anything else must be a JSON object.
    const text = await c.req.text();
    let body = {};
    if (text.trim()) { try { body = JSON.parse(text); } catch { body = null; } }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object.');
    return money.addMilestonePayments(tx, ctx, idParam(c, 'project_not_found'), { replaceIds: body.replaceIds });
  }));

  app.patch('/api/payments/:id', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return money.updatePayment(tx, ctx, idParam(c, 'payment_not_found'), {
      title: body.title,
      amountCents: body.amountCents,
      billedOn: body.billedOn,
      receivedOn: body.receivedOn,
      receiptLineIds: body.receiptLineIds,
      markupPercent: body.markupPercent,
    });
  }));

  app.delete('/api/payments/:id', tenant('financials.edit', async (c, tx, ctx) => {
    await money.deletePayment(tx, ctx, idParam(c, 'payment_not_found'));
  }));

  app.get('/api/projects/:id/costs', tenant('financials.view', (c, tx) => money.listCosts(tx, idParam(c, 'project_not_found'))));

  app.post('/api/projects/:id/costs', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return money.addCost(tx, ctx, idParam(c, 'project_not_found'), {
      description: body.description,
      amountCents: body.amountCents,
      paidBy: body.paidBy,
      costDate: body.costDate,
      changeOrder: body.changeOrder ?? null,
    });
  }));

  app.patch('/api/costs/:id', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return money.updateCost(tx, ctx, idParam(c, 'cost_not_found'), { description: body.description, amountCents: body.amountCents, paidBy: body.paidBy, costDate: body.costDate });
  }));

  app.delete('/api/costs/:id', tenant('financials.edit', async (c, tx, ctx) => {
    await money.deleteCost(tx, ctx, idParam(c, 'cost_not_found'));
  }));

  // --- Contracts and change orders (same audience as the money) ----------------
  app.get('/api/projects/:id/documents', tenant('financials.view', (c, tx) => documents.listDocuments(tx, idParam(c, 'project_not_found'))));

  // Adds the company's signature-request wording for emailSigningLink below.
  // Not enumerable, so it is used for the email but never sent to the screen.
  const withWording = async (tx, doc) => Object.defineProperty(doc, 'wording', { value: await templates.messageFor(tx, 'signature_request'), enumerable: false });

  const emailSigningLink = (c, ctx, doc) => (doc.recipientEmail
    ? mailer.send({ ...signingEmail({
      // The company's own wording, read while the document was being saved.
      wording: doc.wording && templates.fillMessage(doc.wording, { Client: doc.recipientName, Company: ctx.companyName, Document: doc.title }),
      to: doc.recipientEmail,
      companyName: ctx.companyName,
      title: doc.title,
      recipientName: doc.recipientName,
      link: `${originOf(c)}/sign#${doc.token}`,
      days: documents.LINK_DAYS,
      // A client who hits Reply reaches the person who sent it, not a dead mailbox.
      replyTo: c.get('session').email,
    }),
    // Tracked: delivered, opened, and the signing page viewed (src/services/emailtrack.js).
    track: { kind: 'document', projectId: doc.projectId, refId: doc.id, origin: originOf(c) } }, ctx.companyId)
    : false);

  app.post('/api/projects/:id/documents', outboundCapped(1, tenantThen('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    // Proposals and subcontracts are made only from the estimate and the award (their routes below), where the
    // amount comes from the work itself; signing a proposal sets the job's contract (security review, 2026-12-10).
    if (['proposal', 'subcontract'].includes(body.kind)) throw new HttpError(400, 'invalid_document', 'Choose contract, change order or other.');
    return withWording(tx, await documents.createDocument(tx, ctx, idParam(c, 'project_not_found'), {
      kind: body.kind,
      title: body.title,
      body: body.body,
      amountCents: body.amountCents,
      recipientName: body.recipientName,
      recipientEmail: body.recipientEmail,
      fileName: body.fileName,
      fileBase64: body.fileBase64,
      coverLineIds: body.coverLineIds,
    }));
  }, emailSigningLink)));

  app.get('/api/documents/:id', tenant('financials.view', (c, tx) => documents.getDocument(tx, idParam(c, 'document_not_found'))));

  // The PDF is bytes, not JSON, so this route does the tenant steps itself.
  app.get('/api/documents/:id/file', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return pdf(c, await withTenant(db, ctx, (tx) => documents.getDocumentFile(tx, idParam(c, 'document_not_found'))));
  });

  // --- Check register (money: same audience as payments and costs) -----------
  const checkFields = (body) => ({
    checkDate: body.checkDate,
    checkNumber: body.checkNumber,
    payee: body.payee,
    amountCents: body.amountCents,
    category: body.category,
    description: body.description,
    invoice: body.invoice,
    projectId: body.projectId,
    voided: body.voided,
  });

  app.get('/api/checks', tenant('financials.view', (c, tx) => checks.listChecks(tx)));

  // Registered before /api/checks/:id so "attachments" is not read as an id.
  app.get('/api/checks/attachments', tenant('financials.view', (c, tx) => attachments.listCheckAttachments(tx)));

  app.post('/api/checks', tenant('financials.edit', async (c, tx, ctx) => checks.createCheck(tx, ctx, checkFields(await jsonBody(c)))));

  app.patch('/api/checks/:id', tenant('financials.edit', async (c, tx, ctx) =>
    checks.updateCheck(tx, ctx, idParam(c, 'check_not_found'), checkFields(await jsonBody(c)))));

  app.delete('/api/checks/:id', tenant('financials.edit', async (c, tx, ctx) => {
    await checks.deleteCheck(tx, ctx, idParam(c, 'check_not_found'));
  }));

  app.post('/api/checks/:id/attachments', tenant('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return attachments.addAttachment(tx, ctx, null, { ownerKind: 'check', ownerId: idParam(c, 'check_not_found'), fileName: body.fileName, fileBase64: body.fileBase64 }, files);
  }));

  app.get('/api/projects/:id/checks', tenant('financials.view', (c, tx) => checks.listChecks(tx, { projectId: idParam(c, 'project_not_found') })));

  // --- Files clipped to a step, payment or cost ------------------------------
  // A file is as visible as its line. The permission needed depends on the
  // kind of line, so these routes check it themselves; row-level security in
  // 0013 enforces the same rule again.
  const mayChangeLine = (ctx, kind) => ctx.permissions.includes(kind === 'task' ? 'projects.edit' : 'financials.edit');

  app.get('/api/projects/:id/attachments', tenant('projects.view', (c, tx) => attachments.listAttachments(tx, idParam(c, 'project_not_found'))));

  app.post('/api/projects/:id/attachments', tenant('projects.view', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    if (!mayChangeLine(ctx, body.ownerKind)) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    // Checks have their own route above; this one is for a job's own lines.
    if (body.ownerKind === 'check') throw new HttpError(400, 'invalid_attachment', 'Choose the line to attach the file to.');
    return attachments.addAttachment(tx, ctx, idParam(c, 'project_not_found'), {
      ownerKind: body.ownerKind,
      ownerId: body.ownerId,
      fileName: body.fileName,
      fileBase64: body.fileBase64,
    }, files);
  }));

  // Bytes, not JSON, so this route does the tenant steps itself. The type sent
  // is the one the server worked out when the file was attached, and nosniff
  // stops the browser from guessing another.
  app.get('/api/attachments/:id/file', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const file = await withTenant(db, ctx, (tx) => attachments.getAttachmentFile(tx, idParam(c, 'attachment_not_found'), files));
    return c.body(file.bytes, 200, {
      'Content-Type': file.mime,
      // Only PDFs and pictures are shown in the browser; spreadsheets download.
      'Content-Disposition': `${attachments.INLINE_TYPES.includes(file.mime) ? 'inline' : 'attachment'}; filename="${file.fileName.replace(/[^\w. -]/g, '_')}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  // Removing needs the same permission as attaching; without it the database
  // hides the row from the delete and the answer is "not found".
  // The bytes are removed from storage only after the row is gone for good.
  app.delete('/api/attachments/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const key = await withTenant(db, ctx, (tx) => attachments.deleteAttachment(tx, ctx, idParam(c, 'attachment_not_found')));
    if (key) await files.delete(key).catch(() => console.error('Stored file not removed'));
    return c.body(null, 204);
  });

  // A new link is emailed again when the document has a client email.
  app.post('/api/documents/:id/link', outboundCapped(1, tenantThen('financials.edit', async (c, tx, ctx) => withWording(tx, await documents.renewLink(tx, ctx, idParam(c, 'document_not_found'))), emailSigningLink)));

  app.post('/api/documents/:id/void', tenant('financials.edit', (c, tx, ctx) => documents.voidDocument(tx, ctx, idParam(c, 'document_not_found'))));

  // Payment milestones: each company's own split of a contract into bills.
  // Owner and office manage the list; row-level security also lets people who
  // can see money read it, but only this Settings route serves it.
  app.get('/api/settings/milestones', tenant('settings.manage', (c, tx) => money.listMilestones(tx)));

  app.post('/api/settings/milestones', tenant('settings.manage', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return money.createMilestone(tx, ctx, { label: body.label, percent: body.percent });
  }));

  app.patch('/api/settings/milestones/:id', tenant('settings.manage', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return money.updateMilestone(tx, ctx, idParam(c, 'milestone_not_found'), { label: body.label, percent: body.percent, stepId: body.stepId });
  }));

  app.delete('/api/settings/milestones/:id', tenant('settings.manage', async (c, tx, ctx) => {
    await money.deleteMilestone(tx, ctx, idParam(c, 'milestone_not_found'));
  }));

  // --- Clients (core; for the people who run jobs) ------------------------------
  // projects.edit: owner, office and project managers. Crew and outside
  // collaborators have no client list. Money on a profile is added by the
  // service only for people with financials.view.

  const clientInput = (body) => ({
    name: body.name, phone: body.phone, email: body.email, addressLine: body.addressLine, city: body.city, region: body.region, postalCode: body.postalCode,
    billingEmail: body.billingEmail, paymentTerms: body.paymentTerms, taxId: body.taxId, notes: body.notes, archived: body.archived, mobile: body.mobile, smsOk: body.smsOk, contactName: body.contactName,
  });
  const contactInput = (body) => ({ name: body.name, title: body.title, phone: body.phone, email: body.email });

  // Project coordinators (src/services/coordinators.js): the same people who run jobs.
  const coordinatorInput = (body) => ({ name: body.name, organization: body.organization, phone: body.phone, email: body.email, notes: body.notes });
  app.get('/api/coordinators', tenant('projects.edit', (c, tx) => coordinators.listCoordinators(tx)));
  app.post('/api/coordinators', tenant('projects.edit', async (c, tx, ctx) => coordinators.createCoordinator(tx, ctx, coordinatorInput(await jsonBody(c)))));
  app.get('/api/coordinators/:id', tenant('projects.edit', (c, tx) => coordinators.getCoordinator(tx, idParam(c, 'coordinator_not_found'))));
  app.patch('/api/coordinators/:id', tenant('projects.edit', async (c, tx, ctx) => coordinators.updateCoordinator(tx, ctx, idParam(c, 'coordinator_not_found'), coordinatorInput(await jsonBody(c)))));
  app.delete('/api/coordinators/:id', tenant('projects.edit', async (c, tx, ctx) => { await coordinators.deleteCoordinator(tx, ctx, idParam(c, 'coordinator_not_found')); }));
  // E-mail of a job, coordinator or client, read from and sent with the signed-in person's own
  // Gmail and never stored (src/services/mail.js). The service looks the record up under
  // row-level security and checks a conversation belongs to it before opening or answering it.
  const mailPerson = async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return ctx;
  };
  // What a message being written may carry, named field by field (nothing else from the request is passed on).
  const mailInput = (body) => ({
    to: body.to, cc: body.cc, bcc: body.bcc, subject: body.subject, text: body.text, html: body.html, threadId: body.threadId, draftId: body.draftId,
    files: Array.isArray(body.files) ? body.files.map((f) => ({ name: f?.name, mime: f?.mime, base64: f?.base64 })) : [],
    forward: body.forward && typeof body.forward === 'object' ? { threadId: body.forward.threadId, messageId: body.forward.messageId } : null,
  });
  // The Mail section (src/services/mailbox.js): the person's own mailbox, from their own index.
  // sync brings the index a step closer to Gmail; the screen calls it again while `more` is true.
  // A sync may save a conversation's files into its job (src/services/mailbox.js readBodies); those then go to the
  // company's Dropbox like any job file, after the answer (waitUntil) so the Mail screen does not wait. The copy
  // runs on every sync, not only one that saved files: a sync cut off mid-way (the person left Mail) saved files but
  // never copied them, and they waited for the daily run (2026-12-17). With nothing waiting it is one quick query.
  app.post('/api/mail/sync', async (c) => {
    const ctx = await mailPerson(c);
    const out = await mailbox.syncMailbox({ db, connectors, files }, ctx);
    {
      const copy = dropbox.copyPending({ db, connectors, files }, ctx.companyId, 6).catch(() => {});
      let later = null;
      try { later = c.executionCtx; } catch { later = null; }
      if (later?.waitUntil) later.waitUntil(copy); else await copy;
    }
    return c.json(out);
  });
  app.get('/api/mail/count', tenant('projects.edit', (c, tx) => mailbox.unreadCount(tx)));
  // The writing helper in the e-mail editor (src/services/mailbox.js assistInput, receipts.js writeMail). It costs
  // money on the company's Anthropic account, so it goes through the same daily AI cap as reading receipts.
  // Address suggestions while typing To, Cc or Bcc (src/services/mailbox.js contacts).
  app.get('/api/mail/contacts', async (c) => c.json({ contacts: await mailbox.contacts({ db }, await mailPerson(c), c.req.query('q')) }));
  app.post('/api/mail/assist', async (c) => {
    const ctx = await mailPerson(c);
    const input = await mailbox.assistInput({ db, connectors }, ctx, await jsonBody(c));
    if (!reader?.writeMail) throw new HttpError(409, 'reader_off', 'The AI helper is not set up yet.');
    return c.json(await receipts.readCapped((fn) => withSystem(db, fn), reader, ctx.companyId, null, 'text/plain', () => reader.writeMail(input)));
  });
  app.get('/api/mail/signature', tenant('projects.edit', (c, tx) => mailbox.signature(tx)));
  app.get('/api/mail', async (c) => c.json(await mailbox.listMailbox({ db, connectors }, await mailPerson(c), { folder: c.req.query('folder') || 'inbox', before: c.req.query('before') || null, q: c.req.query('q') || '' })));
  app.get('/api/mail/threads/:threadId', async (c) => c.json(await mailbox.openThread({ db, connectors }, await mailPerson(c), c.req.param('threadId'))));
  app.patch('/api/mail/threads/:threadId', async (c) => {
    const ctx = await mailPerson(c);
    const body = await jsonBody(c);
    return c.json(await mailbox.changeThread({ db, connectors }, ctx, c.req.param('threadId'), { action: body.action, projectId: body.projectId }));
  });
  // A conversation's photos and PDFs, for the Mail list's picture tile (mail.threadFiles).
  app.get('/api/mail/threads/:threadId/files', async (c) => c.json(await mail.threadFiles({ db, connectors }, await mailPerson(c), 'mailbox', null, c.req.param('threadId'))));
  // An unfinished message is kept in the person's own Gmail Drafts; nothing is sent.
  app.post('/api/mail/drafts', async (c) => {
    const ctx = await mailPerson(c);
    return c.json(await mail.saveDraft({ db, connectors }, ctx, 'mailbox', null, mailInput(await jsonBody(c))));
  });
  app.post('/api/mail/send', async (c) => {
    const ctx = await mailPerson(c);
    const body = await jsonBody(c);
    return c.json(await mail.sendMail({ db, connectors }, ctx, 'mailbox', null, mailInput(body)));
  });
  // A message's formatted text and its files, for the Mail section and for the E-mail tabs.
  // The HTML of an e-mail is someone else's page, so it is sent under its own strict rules:
  // no scripts (none are allowed to load and the page is sandboxed without them), no forms,
  // nothing fetched except pictures the message carries (and, only when the person asked with
  // ?images=1, pictures from the internet). It keeps the app's own origin only so the screen
  // can measure its height; with scripts off it cannot use that. A file is a download unless
  // it is a picture or a PDF, and is never served as a web page.
  const mailParts = (base, lookup) => {
    app.get(`${base}/:threadId/messages/:messageId/html`, async (c) => {
      const ctx = await mailPerson(c);
      const [kind, id] = lookup(c);
      const files = `${new URL(c.req.url).pathname.replace(/\/html$/, '')}/files`;
      const html = await mail.messageHtml({ db, connectors }, ctx, kind, id, c.req.param('threadId'), c.req.param('messageId'), files);
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src data: ${originOf(c)}${files}/${c.req.query('images') === '1' ? ' https:' : ''}; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'; form-action 'none'; base-uri 'none'`,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'private, no-store',
        },
      });
    });
    app.get(`${base}/:threadId/messages/:messageId/files/:index`, async (c) => {
      const ctx = await mailPerson(c);
      const [kind, id] = lookup(c);
      const file = await mail.messageFile({ db, connectors }, ctx, kind, id, c.req.param('threadId'), c.req.param('messageId'), c.req.param('index'));
      return new Response(file.bytes, {
        headers: {
          'Content-Type': file.mime,
          'Content-Disposition': `${file.inline ? 'inline' : 'attachment'}; filename="${file.name.replace(/[^\w. -]/g, '_')}"`,
          // nosniff keeps the browser to the type given: only a picture or a PDF is ever shown, anything else downloads.
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        },
      });
    });
  };
  // The blank page the screens write formatted text in (a message, a signature). It is a page of
  // its own so formatting pasted into it (colours, fonts) can show, which the app's own pages do
  // not allow; nothing in it can run or submit, and it only loads pictures.
  app.get('/api/mail/editor', async (c) => {
    await mailPerson(c);
    return new Response('<!doctype html><html><head><meta charset="utf-8"><style>html{height:100%}body{font:14.5px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#0b1f44;margin:0;padding:10px;min-height:calc(100% - 20px);overflow-wrap:anywhere;outline:none}img{max-width:100%;height:auto}blockquote{margin:8px 0;padding-left:8px;border-left:3px solid #cfd6e2;color:#5b6679}p{margin:0 0 8px}</style></head><body></body></html>', {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; sandbox allow-same-origin; frame-ancestors 'self'; form-action 'none'; base-uri 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    });
  });
  mailParts('/api/mail/threads', () => ['mailbox', null]);
  for (const [path, kind, missing] of [['projects', 'project', 'project_not_found'], ['coordinators', 'coordinator', 'coordinator_not_found'], ['clients', 'client', 'client_not_found']]) mailParts(`/api/${path}/:id/mail`, (c) => [kind, idParam(c, missing)]);
  // The same three routes for a job, a coordinator and a client: the list, one conversation,
  // and sending (a new message, or an answer when the body names a conversation).
  for (const [path, kind, missing] of [['projects', 'project', 'project_not_found'], ['coordinators', 'coordinator', 'coordinator_not_found'], ['clients', 'client', 'client_not_found']]) {
    app.get(`/api/${path}/:id/mail`, async (c) => c.json(await mail.listMail({ db, connectors }, await mailPerson(c), kind, idParam(c, missing))));
    app.get(`/api/${path}/:id/mail/:threadId`, async (c) => c.json(await mail.readMail({ db, connectors }, await mailPerson(c), kind, idParam(c, missing), c.req.param('threadId'))));
    app.post(`/api/${path}/:id/mail`, async (c) => {
      const ctx = await mailPerson(c);
      const body = await jsonBody(c);
      return c.json(await mail.sendMail({ db, connectors }, ctx, kind, idParam(c, missing), mailInput(body)));
    });
  }

  app.get('/api/clients', tenant('projects.edit', (c, tx, ctx) => clients.listClients(tx, ctx)));
  app.post('/api/clients', tenant('projects.edit', async (c, tx, ctx) => clients.createClient(tx, ctx, clientInput(await jsonBody(c)))));
  app.get('/api/clients/:id', tenant('projects.edit', (c, tx, ctx) => clients.getClient(tx, ctx, idParam(c, 'client_not_found'))));
  app.patch('/api/clients/:id', tenant('projects.edit', async (c, tx, ctx) => clients.updateClient(tx, ctx, idParam(c, 'client_not_found'), clientInput(await jsonBody(c)))));
  app.delete('/api/clients/:id', tenant('projects.edit', async (c, tx, ctx) => { await clients.deleteClient(tx, ctx, idParam(c, 'client_not_found')); }));
  app.post('/api/clients/:id/contacts', tenant('projects.edit', async (c, tx, ctx) => clients.addContact(tx, ctx, idParam(c, 'client_not_found'), contactInput(await jsonBody(c)))));
  app.patch('/api/client-contacts/:id', tenant('projects.edit', async (c, tx) => clients.updateContact(tx, idParam(c, 'contact_not_found'), contactInput(await jsonBody(c)))));
  app.delete('/api/client-contacts/:id', tenant('projects.edit', async (c, tx) => { await clients.deleteContact(tx, idParam(c, 'contact_not_found')); }));

  // --- Folders of files on a job or a client (src/services/files.js) --------------
  // Uploads arrive as the file's raw bytes with the folder and name in the
  // address, so a large photo is never wrapped in JSON. Which folders a person
  // may see, add to or remove from is decided by the service and, again, by
  // row-level security (0026); projects.view is only the way in.
  const sendFile = (c, file) => c.body(file.bytes, 200, {
    'Content-Type': file.mime,
    // Only PDFs and pictures are shown in the browser; spreadsheets download.
    'Content-Disposition': `${attachments.INLINE_TYPES.includes(file.mime) ? 'inline' : 'attachment'}; filename="${file.fileName.replace(/[^\w. -]/g, '_')}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  const upload = (kind, notFoundCode) => tenant('projects.view', async (c, tx, ctx) => {
    // Refuse an oversize upload from its declared length before reading it.
    if (Number(c.req.header('content-length') ?? 0) > folders.MAX_FILE_BYTES) throw new HttpError(400, 'invalid_file', 'Files can be up to 25 MB.');
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    // labels: comma-separated label ids for a job file (an old folder name still works and means its label).
    const labelIds = (c.req.query('labels') ?? '').split(',').filter(Boolean);
    return folders.addFile(tx, ctx, { kind, id: idParam(c, notFoundCode) }, { folder: c.req.query('folder'), labelIds, fileName: c.req.query('name'), bytes }, files);
  });
  // After a job file is saved, send it (and a few still waiting) to the
  // company's Dropbox if they switched that on. It runs after the upload's own
  // transaction, and a Dropbox problem never fails the upload. On Cloudflare it
  // runs after the answer has gone back (waitUntil), so the phone does not wait
  // for Dropbox (owner, 2026-12-16: "slow when images are uploaded"); anything it
  // does not finish is copied by the daily run. Elsewhere (tests) it is awaited.
  const thenCopy = (handler) => async (c) => {
    const res = await handler(c);
    if (!res.ok) return res;
    const copy = (async () => {
      const ctx = await tenantContext(c).catch(() => null);
      if (ctx) await dropbox.copyPending({ db, connectors, files }, ctx.companyId, 5).catch(() => {});
    })();
    let later = null;
    try { later = c.executionCtx; } catch { later = null; }
    if (later?.waitUntil) later.waitUntil(copy); else await copy;
    return res;
  };

  // --- Dropbox for a job's files (src/services/dropbox.js; owner, 2026-12-14) ---------------------------------------
  // Browsing shows the whole company Dropbox, so it is for people who run jobs (projects.edit), not crew. Each route
  // checks the person's own access first; the Dropbox steps then run as the system with the company named.
  const runsJobs = async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return ctx;
  };
  const dropboxDeps = { db, connectors, files };
  app.get('/api/dropbox/linked', async (c) => c.json({ connected: await dropbox.connected(dropboxDeps, (await runsJobs(c)).companyId) }));
  app.get('/api/dropbox/browse', async (c) => c.json(await dropbox.browse(dropboxDeps, await runsJobs(c), c.req.query('path') ?? '')));
  // Find job folders / link them all at once (Settings > Connections > Dropbox): owner and office, who run the setting,
  // and who may also change jobs.
  const linksJobs = async (c) => {
    const ctx = await runsJobs(c);
    if (!ctx.permissions.includes('settings.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return ctx;
  };
  app.get('/api/dropbox/job-folders', async (c) => c.json(await dropbox.findJobFolders(dropboxDeps, await linksJobs(c))));
  app.post('/api/dropbox/job-folders', async (c) => {
    const ctx = await linksJobs(c);
    return c.json(await dropbox.linkFolders(dropboxDeps, ctx, (await jsonBody(c)).links));
  });
  app.post('/api/projects/:id/dropbox/import', async (c) => {
    const ctx = await runsJobs(c);
    const body = await jsonBody(c);
    const out = await dropbox.importFiles(dropboxDeps, ctx, idParam(c, 'project_not_found'), { chosen: body.files, labelIds: Array.isArray(body.labelIds) ? body.labelIds : [] });
    return c.json(out);
  });
  // A job's Files tab tools (src/services/jobfiles.js): locked folders (owner and office only, checked there and by
  // row-level security), sending ticked files from the person's own Gmail, and moving them into a Dropbox folder.
  app.get('/api/projects/:id/folder-locks', async (c) => c.json(await jobFiles.listLocks(db, await tenantContext(c), idParam(c, 'project_not_found'))));
  app.put('/api/projects/:id/folder-locks', async (c) => {
    const ctx = await tenantContext(c);
    const body = await jsonBody(c);
    return c.json(await jobFiles.setLock(db, ctx, idParam(c, 'project_not_found'), { folder: body.folder, locked: body.locked === true }));
  });
  app.post('/api/projects/:id/files/send', async (c) => {
    const ctx = await runsJobs(c);
    const body = await jsonBody(c);
    return c.json(await jobFiles.sendFiles(dropboxDeps, ctx, idParam(c, 'project_not_found'), { fileIds: body.fileIds, to: body.to, note: body.note }));
  });
  app.post('/api/projects/:id/files/move', async (c) => {
    const ctx = await runsJobs(c);
    const body = await jsonBody(c);
    return c.json(await jobFiles.moveFiles(dropboxDeps, ctx, idParam(c, 'project_not_found'), { fileIds: body.fileIds, folder: body.folder }));
  });
  // The To box's suggestions for people who send job files (the same list as Internal documents).
  app.get('/api/recipients', tenant('projects.edit', (c, tx) => internalDocs.recipients(tx, c.req.query('q'))));
  app.put('/api/projects/:id/dropbox-folder', async (c) => {
    const ctx = await runsJobs(c);
    const id = idParam(c, 'project_not_found');
    const out = await dropbox.linkFolder(dropboxDeps, ctx, id, (await jsonBody(c)).path);
    // What is already in the folder comes in now; a Dropbox problem does not undo the link.
    const pulled = out.folder ? await dropbox.pullFolder(dropboxDeps, ctx.companyId, id).catch(() => ({ added: 0 })) : { added: 0 };
    return c.json({ ...out, added: pulled.added });
  });
  app.post('/api/projects/:id/dropbox/sync', async (c) => {
    const ctx = await runsJobs(c);
    const id = idParam(c, 'project_not_found');
    if (!(await withTenant(db, ctx, (tx) => tx.query('SELECT 1 FROM projects WHERE id = $1', [id]))).rows.length) throw new HttpError(404, 'project_not_found');
    const pulled = await dropbox.pullFolder(dropboxDeps, ctx.companyId, id);
    const copied = await dropbox.copyPending(dropboxDeps, ctx.companyId, 25).catch(() => 0);
    return c.json({ added: pulled.added, skipped: pulled.skipped, more: pulled.more === true, copied });
  });

  // --- Estimate (the bid for a job, on the client's form) -----------------------
  // Money: financials.view to read, financials.edit to change (also enforced by row-level security).
  const lineParam = (c) => {
    const id = c.req.param('lineId');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, 'estimate_line_not_found');
    return id;
  };
  app.get('/api/estimates', tenant('financials.view', (c, tx) => estimates.listEstimates(tx)));
  app.get('/api/projects/:id/estimate', tenant('financials.view', (c, tx) => estimates.getEstimate(tx, idParam(c, 'project_not_found'))));
  app.post('/api/projects/:id/estimate', tenant('financials.edit', async (c, tx, ctx) => estimates.startEstimate(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.put('/api/projects/:id/estimate', tenant('financials.edit', async (c, tx, ctx) => estimates.saveHeader(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.delete('/api/projects/:id/estimate', tenant('financials.edit', (c, tx, ctx) => estimates.removeEstimate(tx, ctx, idParam(c, 'project_not_found'))));
  app.post('/api/projects/:id/estimate/import', tenant('financials.edit', async (c, tx, ctx) => estimates.importRows(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.post('/api/projects/:id/estimate/lines', tenant('financials.edit', async (c, tx, ctx) => estimates.addLine(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.put('/api/projects/:id/estimate/lines/:lineId', tenant('financials.edit', async (c, tx, ctx) => estimates.saveLine(tx, ctx, idParam(c, 'project_not_found'), lineParam(c), await jsonBody(c))));
  app.delete('/api/projects/:id/estimate/lines/:lineId', tenant('financials.edit', (c, tx, ctx) => estimates.removeLine(tx, ctx, idParam(c, 'project_not_found'), lineParam(c))));
  // Saved versions of an estimate (a BUDGET bid kept when the FIRM one is made from it).
  app.post('/api/projects/:id/estimate/versions', tenant('financials.edit', async (c, tx, ctx) => estimates.saveVersion(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.get('/api/projects/:id/estimate/versions/:version', tenant('financials.view', (c, tx) => {
    const version = Number(c.req.param('version'));
    if (!Number.isInteger(version) || version < 1 || version > 1000) throw new HttpError(404, 'estimate_version_not_found');
    return estimates.getVersion(tx, idParam(c, 'project_not_found'), version);
  }));

  // A proposal made from the estimate, sent on a signing link like a contract; approving it makes the budget.
  app.post('/api/projects/:id/estimate/proposal', outboundCapped(1, tenantThen('financials.edit', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    const projectId = idParam(c, 'project_not_found');
    const wording = await estimates.proposalWording(tx, projectId);
    return withWording(tx, await documents.createDocument(tx, ctx, projectId, {
      kind: 'proposal', title: wording.title, body: wording.body, amountCents: wording.totalCents,
      recipientName: body.recipientName, recipientEmail: body.recipientEmail,
    }));
  }, emailSigningLink)));
  app.get('/api/projects/:id/estimate/proposal/preview', tenant('financials.view', (c, tx) => estimates.proposalWording(tx, idParam(c, 'project_not_found'))));

  // --- Budget vs actual (src/services/budget.js) --------------------------------
  app.get('/api/projects/:id/budget', tenant('financials.view', (c, tx) => budget.getBudget(tx, idParam(c, 'project_not_found'))));
  app.put('/api/projects/:id/budget/links', tenant('financials.edit', async (c, tx, ctx) => budget.setLink(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));

  // --- Subcontractors and their bids (src/services/subs.js, src/services/bids.js) --------
  // Money: financials.view to read, financials.edit to change (also enforced by row-level security).
  app.get('/api/subs', tenant('financials.view', (c, tx) => subs.listSubs(tx, { archived: c.req.query('archived') === '1' })));
  app.post('/api/subs', tenant('financials.edit', async (c, tx, ctx) => subs.createSub(tx, ctx, await jsonBody(c))));
  app.put('/api/subs/:id', tenant('financials.edit', async (c, tx, ctx) => subs.updateSub(tx, ctx, idParam(c, 'sub_not_found'), await jsonBody(c))));
  app.post('/api/subs/:id/archive', tenant('financials.edit', async (c, tx, ctx) => subs.archiveSub(tx, ctx, idParam(c, 'sub_not_found'), (await jsonBody(c)).archived)));
  app.get('/api/projects/:id/bid-packages', tenant('financials.view', (c, tx) => bids.listPackages(tx, idParam(c, 'project_not_found'))));
  app.post('/api/projects/:id/bid-packages', tenant('financials.edit', async (c, tx, ctx) => bids.createPackage(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.put('/api/bid-packages/:id', tenant('financials.edit', async (c, tx, ctx) => bids.updatePackage(tx, ctx, idParam(c, 'bid_package_not_found'), await jsonBody(c))));
  app.delete('/api/bid-packages/:id', tenant('financials.edit', (c, tx, ctx) => bids.deletePackage(tx, ctx, idParam(c, 'bid_package_not_found'))));
  app.get('/api/bid-packages/:id/level', tenant('financials.view', (c, tx) => bids.level(tx, idParam(c, 'bid_package_not_found'))));
  app.post('/api/bid-packages/:id/award', tenant('financials.edit', async (c, tx, ctx) => {
    const out = await bids.award(tx, ctx, idParam(c, 'bid_package_not_found'), await jsonBody(c));
    // After the save: the awarded subs are told they're on the job by text (when they take texts, 0077).
    c.set('after', () => text(ctx.companyId, 'crew_assigned', { projectId: out.projectId, subIds: out.subcontracts.map((m) => m.subId) }));
    return out;
  }));
  // Invites: the links are e-mailed once saved; each sub without an e-mail gets its link back to copy.
  app.post('/api/bid-packages/:id/invites', outboundCapped(async (c) => { const b = await c.req.json().catch(() => ({})); return Array.isArray(b?.subIds) ? Math.min(b.subIds.length, 30) : 1; }, tenantThen('financials.edit', async (c, tx, ctx) => bids.invite(tx, ctx, idParam(c, 'bid_package_not_found'), await jsonBody(c)), async (c, ctx, saved) => {
    let sent = 0;
    for (const i of saved.invites) {
      const ok = await mailer.send(bidInviteEmail({
        to: i.email, replyTo: c.get('session').email, companyName: ctx.companyName, subName: i.subName, trade: saved.trade, jobName: saved.jobName,
        due: saved.dueAt ? new Date(saved.dueAt).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' }) : '',
        link: `${originOf(c)}/bid#${i.token}`, days: bids.LINK_DAYS,
      }), ctx.companyId);
      i.emailed = ok;
      if (ok) sent += 1;
    }
    return sent;
  })));
  app.put('/api/bid-invites/:id', tenant('financials.edit', async (c, tx, ctx) => bids.typeBid(tx, ctx, idParam(c, 'bid_not_found'), await jsonBody(c))));
  // Reads a sub's PDF quote into a draft bid the office checks and saves (PUT above, source 'pdf'). The PDF is the
  // one sent with the request, or else the one the sub attached on their page. Under the same daily spending cap
  // as receipts (receipts.readCapped): each read costs money on the company's Anthropic account.
  app.post('/api/bid-invites/:id/read-quote', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const body = await jsonBody(c);
    const id = idParam(c, 'bid_not_found');
    const { scope, quoteBase64 } = await withTenant(db, ctx, (tx) => bids.quoteForReading(tx, id));
    const data = typeof body.fileBase64 === 'string' && body.fileBase64 ? body.fileBase64 : quoteBase64;
    if (!data || data.length > 7_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new HttpError(400, 'invalid_bid', 'Attach the quote PDF (up to 5 MB).');
    const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
    if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') throw new HttpError(400, 'invalid_bid', 'Only a PDF quote can be read.');
    return c.json(await receipts.readCapped((fn) => withSystem(db, fn), reader, ctx.companyId, bytes, 'application/pdf', () => reader.readQuote(bytes, scope)));
  });
  app.get('/api/bid-invites/:id/quote', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return pdf(c, await withTenant(db, ctx, (tx) => bids.quoteFile(tx, idParam(c, 'bid_not_found'))));
  });
  // RFIs on a job (src/services/rfis.js): projects.edit. The subs' links name subs, so they are listed for, and made
  // by, people with money rights only (row-level security also enforces it).
  app.get('/api/projects/:id/rfis', tenant('projects.edit', async (c, tx, ctx) => {
    const projectId = idParam(c, 'project_not_found');
    return { rfis: await rfis.listRfis(tx, projectId), links: ctx.permissions.includes('financials.view') ? await rfis.listLinks(tx, projectId) : null };
  }));
  app.post('/api/projects/:id/rfis', tenant('projects.edit', async (c, tx, ctx) => rfis.createRfi(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.patch('/api/rfis/:id', tenant('projects.edit', async (c, tx, ctx) => rfis.updateRfi(tx, ctx, idParam(c, 'rfi_not_found'), await jsonBody(c))));
  app.delete('/api/rfis/:id', tenant('projects.edit', (c, tx, ctx) => rfis.deleteRfi(tx, ctx, idParam(c, 'rfi_not_found'))));
  // Answering settles the RFI; the sub who asked is told by e-mail (their address read as the system, since a PM
  // without money rights may answer).
  app.post('/api/rfis/:id/answer', tenantThen('projects.edit', async (c, tx, ctx) => rfis.answerRfi(tx, ctx, idParam(c, 'rfi_not_found'), await jsonBody(c), c.get('session').name || c.get('session').email), async (c, ctx, r) => {
    const to = await rfis.subEmail(db, ctx.companyId, r.subId);
    return to ? mailer.send(rfiAnsweredEmail({ to, replyTo: c.get('session').email, companyName: ctx.companyName, label: r.label, subject: r.subject, jobName: r.jobName, answer: r.answer, link: '' }), ctx.companyId) : false;
  }));
  // Sends the RFI to the engineer. The link comes back too, so it can be shared by hand when the e-mail fails.
  app.post('/api/rfis/:id/send', outboundCapped(1, tenantThen('projects.edit', async (c, tx, ctx) => {
    const { rfi, token } = await rfis.sendToEngineer(tx, ctx, idParam(c, 'rfi_not_found'), await jsonBody(c));
    return { ...rfi, link: `${originOf(c)}/rfi#${token}` };
  }, (c, ctx, r) => mailer.send(rfiEngineerEmail({
    to: r.engineerEmail, replyTo: c.get('session').email, companyName: ctx.companyName, engineerName: r.engineerName, label: r.label, subject: r.subject,
    jobName: r.jobName, sheet: r.sheet, question: r.question, due: r.dueOn ? new Date(`${r.dueOn}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', dateStyle: 'medium' }) : '',
    link: r.link, days: rfis.ENGINEER_LINK_DAYS,
  }), ctx.companyId))));
  app.post('/api/projects/:id/rfi-links', outboundCapped(1, tenantThen('financials.edit', async (c, tx, ctx) => {
    const made = await rfis.makeLink(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c));
    return { subName: made.subName, email: made.email, jobName: made.jobName, link: `${originOf(c)}/rfi-ask#${made.token}` };
  }, (c, ctx, made) => (made.email ? mailer.send(rfiLinkEmail({ to: made.email, replyTo: c.get('session').email, companyName: ctx.companyName, subName: made.subName, jobName: made.jobName, link: made.link, days: rfis.SUB_LINK_DAYS }), ctx.companyId) : false))));

  // Submittals on a job (src/services/submittals.js): projects.edit, like RFIs. The subs' job links are shared with
  // RFIs (rfi_links), listed here too for people with money rights.
  app.get('/api/projects/:id/submittals', tenant('projects.edit', async (c, tx, ctx) => {
    const projectId = idParam(c, 'project_not_found');
    return { submittals: await submittals.listSubmittals(tx, projectId), links: ctx.permissions.includes('financials.view') ? await rfis.listLinks(tx, projectId) : null };
  }));
  app.post('/api/projects/:id/submittals', tenant('projects.edit', async (c, tx, ctx) => submittals.createSubmittals(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.patch('/api/submittals/:id', tenant('projects.edit', async (c, tx, ctx) => submittals.updateSubmittal(tx, ctx, idParam(c, 'submittal_not_found'), await jsonBody(c))));
  app.delete('/api/submittals/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const keys = await withTenant(db, ctx, (tx) => submittals.deleteSubmittal(tx, ctx, idParam(c, 'submittal_not_found')));
    // The packages go once the rows are gone; a file left behind by a failure here is unreachable, never shown.
    for (const key of keys) await files.delete(key).catch(() => {});
    return c.body(null, 204);
  });
  app.post('/api/submittals/:id/revisions', tenant('projects.edit', async (c, tx, ctx) => submittals.addRevision(tx, ctx, idParam(c, 'submittal_not_found'), await packageBody(c), files)));
  app.get('/api/submittals/:id/revisions/:rev/file', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return pdfDownload(c, await withTenant(db, ctx, (tx) => submittals.revisionFile(tx, idParam(c, 'submittal_not_found'), revParam(c), files)));
  });
  // The reader checks the latest package against the requirements, under the daily reading cap (each check costs
  // money on the Anthropic account). The result is saved on the revision and shown beside it.
  app.post('/api/submittals/:id/check', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const id = idParam(c, 'submittal_not_found');
    const job = await withTenant(db, ctx, (tx) => submittals.forCheck(tx, id, files));
    const check = await receipts.readCapped((fn) => withSystem(db, fn), reader, ctx.companyId, job.bytes, 'application/pdf', () => reader.checkSubmittal(job.bytes, job));
    await withTenant(db, ctx, (tx) => submittals.saveCheck(tx, job.revisionId, check));
    return c.json(check);
  });
  app.post('/api/submittals/:id/decide', tenantThen('projects.edit', async (c, tx, ctx) => submittals.decide(tx, ctx, idParam(c, 'submittal_not_found'), await jsonBody(c), c.get('session').name || c.get('session').email), async (c, ctx, s) => {
    const to = await submittals.subEmail(db, ctx.companyId, s.subId);
    const r = s.revisions[0];
    return to ? mailer.send(submittalDecisionEmail({ to, replyTo: c.get('session').email, companyName: ctx.companyName, label: s.label, title: s.title, jobName: s.jobName, rev: r.rev, decision: submittals.DECISION_WORDS[r.decision], notes: r.decisionNotes }), ctx.companyId) : false;
  }));
  app.post('/api/submittals/:id/send', outboundCapped(1, tenantThen('projects.edit', async (c, tx, ctx) => {
    const { submittal, token } = await submittals.sendToReviewer(tx, ctx, idParam(c, 'submittal_not_found'), await jsonBody(c));
    return { ...submittal, link: `${originOf(c)}/submittal#${token}` };
  }, (c, ctx, s) => mailer.send(submittalReviewEmail({
    to: s.reviewerEmail, replyTo: c.get('session').email, companyName: ctx.companyName, reviewerName: s.reviewerName, label: s.label, title: s.title,
    specSection: s.specSection, jobName: s.jobName, rev: s.revisions[0].rev, link: s.link, days: submittals.REVIEWER_LINK_DAYS,
  }), ctx.companyId))));

  // The plan viewer's scale and marks per sheet of a job PDF (src/services/plan-sheets.js). Anyone who may see the
  // file may read them (crew too); saving needs projects.edit.
  app.get('/api/files/:id/sheets', tenant('projects.view', (c, tx) => planSheets.listSheets(tx, idParam(c, 'file_not_found'))));
  // A question about the plans to the reader (src/services/receipts.js askPlans): about one sheet (a picture of it
  // and of the part zoomed in on, made by the viewer) or about the whole set (the PDF, read from storage). For people
  // who run jobs, under the daily reading cap, since each question costs money on the Anthropic account. Nothing is
  // stored; the viewer keeps the conversation.
  app.post('/api/files/:id/ask', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const id = idParam(c, 'file_not_found');
    const body = await jsonBody(c);
    const q = planSheets.readQuestion(body);
    let bytes; let mime; let extra = [];
    if (q.scope === 'set') {
      bytes = await withTenant(db, ctx, (tx) => planSheets.pdfBytes(tx, id, files));
      mime = 'application/pdf';
    } else {
      // The file must still be one this person may see, even though only the viewer's pictures are sent.
      await withTenant(db, ctx, (tx) => planSheets.listSheets(tx, id));
      const sheet = planSheets.readPicture(body.imageBase64);
      if (!sheet) throw new HttpError(400, 'invalid_question', 'The sheet picture could not be read. Close the sheet and open it again.');
      ({ bytes, mime } = sheet);
      const zoomed = planSheets.readPicture(body.zoomBase64);
      if (zoomed) extra = [zoomed];
    }
    return c.json(await receipts.readCapped((fn) => withSystem(db, fn), reader, ctx.companyId, bytes, mime, () => reader.askPlans(bytes, mime, { ...q, extra })));
  });
  app.put('/api/files/:id/sheets/:page', tenant('projects.edit', async (c, tx, ctx) => planSheets.saveSheet(tx, ctx, idParam(c, 'file_not_found'), Number(c.req.param('page')), await jsonBody(c))));

  // What subs are owed and paid (src/services/subpay.js): subcontracts added without a bid, and payments to subs.
  app.get('/api/projects/:id/subcontracts', tenant('financials.view', (c, tx) => subpay.jobSubcontracts(tx, idParam(c, 'project_not_found'))));
  app.post('/api/projects/:id/subcontracts', tenant('financials.edit', async (c, tx, ctx) => subpay.addSubcontract(tx, ctx, idParam(c, 'project_not_found'), await jsonBody(c))));
  app.get('/api/subcontracts/:id', tenant('financials.view', (c, tx) => subpay.getSubcontract(tx, c.req.param('id'))));
  app.patch('/api/subcontracts/:id', tenant('financials.edit', async (c, tx, ctx) => subpay.updateSubcontract(tx, ctx, c.req.param('id'), await jsonBody(c))));
  app.delete('/api/subcontracts/:id', tenant('financials.edit', (c, tx, ctx) => subpay.deleteSubcontract(tx, ctx, c.req.param('id'))));
  app.post('/api/subcontracts/:id/payments', tenant('financials.edit', async (c, tx, ctx) => subpay.addPayment(tx, ctx, c.req.param('id'), await jsonBody(c))));
  app.delete('/api/subcontract-payments/:id', tenant('financials.edit', (c, tx, ctx) => subpay.deletePayment(tx, ctx, c.req.param('id'))));
  app.get('/api/subs/:id/payments', tenant('financials.view', (c, tx) => subpay.subSubcontracts(tx, c.req.param('id'))));
  app.get('/api/subcontracts/:id/wording', tenant('financials.view', (c, tx) => bids.subcontractWording(tx, idParam(c, 'subcontract_not_found'))));
  app.get('/api/subcontracts/:id/changes', tenant('financials.view', (c, tx) => bids.listChanges(tx, idParam(c, 'subcontract_not_found'))));
  app.post('/api/subcontracts/:id/changes', tenant('financials.edit', async (c, tx, ctx) => bids.addChange(tx, ctx, idParam(c, 'subcontract_not_found'), await jsonBody(c))));
  // The subcontract sent to the sub to sign online, on the same signing link as contracts (src/services/documents.js).
  app.post('/api/subcontracts/:id/send', outboundCapped(1, tenantThen('financials.edit', async (c, tx, ctx) => {
    const id = idParam(c, 'subcontract_not_found');
    const w = await bids.subcontractWording(tx, id);
    const body = await jsonBody(c);
    const doc = await documents.createDocument(tx, ctx, w.projectId, { kind: 'subcontract', title: w.title, body: w.body, recipientName: w.recipientName, recipientEmail: body.recipientEmail ?? w.recipientEmail });
    await bids.setDocument(tx, id, doc.id);
    return withWording(tx, doc);
  }, emailSigningLink)));

  // --- Price book and markup rules (src/services/price-book.js) ------------------
  // Money: financials.view to read, financials.edit to change (also enforced by row-level security).
  app.get('/api/price-items', tenant('financials.view', (c, tx) => priceBook.listItems(tx)));
  app.post('/api/price-items', tenant('financials.edit', async (c, tx, ctx) => priceBook.createItem(tx, ctx, await jsonBody(c))));
  app.put('/api/price-items/:id', tenant('financials.edit', async (c, tx, ctx) => priceBook.updateItem(tx, ctx, idParam(c, 'price_item_not_found'), await jsonBody(c))));
  app.delete('/api/price-items/:id', tenant('financials.edit', (c, tx, ctx) => priceBook.deleteItem(tx, ctx, idParam(c, 'price_item_not_found'))));
  app.put('/api/estimate-rules', tenant('financials.edit', async (c, tx, ctx) => priceBook.saveRules(tx, ctx, await jsonBody(c))));

  app.get('/api/projects/:id/files', tenant('projects.view', (c, tx) => folders.listJobFiles(tx, idParam(c, 'project_not_found'))));
  // File labels: the list for everyone who sees jobs; Settings people add, change and delete them.
  const labelParam = (c) => { const id = c.req.param('id'); if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, 'label_not_found'); return id; };
  app.get('/api/file-labels', tenant('projects.view', (c, tx) => folders.listLabels(tx)));
  app.post('/api/file-labels', tenant('settings.manage', async (c, tx, ctx) => folders.createLabel(tx, ctx, await jsonBody(c))));
  app.patch('/api/file-labels/:id', tenant('settings.manage', async (c, tx, ctx) => folders.updateLabel(tx, ctx, labelParam(c), await jsonBody(c))));
  app.delete('/api/file-labels/:id', tenant('settings.manage', (c, tx, ctx) => folders.deleteLabel(tx, ctx, labelParam(c))));
  app.put('/api/files/:id/labels', tenant('projects.edit', async (c, tx, ctx) => folders.setFileLabels(tx, ctx, idParam(c, 'file_not_found'), (await jsonBody(c)).labelIds)));
  app.post('/api/projects/:id/files', thenCopy(upload('job', 'project_not_found')));
  // Open to everyone who runs jobs: row-level security leaves out what each may not see.
  app.get('/api/clients/:id/files', tenant('projects.edit', (c, tx) => folders.listClientFiles(tx, idParam(c, 'client_not_found'))));
  app.post('/api/clients/:id/files', upload('client', 'client_not_found'));

  // Settings → Internal documents (src/services/internaldocs.js): owners and office managers only.
  app.get('/api/internal-documents', tenant('settings.manage', (c, tx) => internalDocs.listDocuments(tx)));
  app.get('/api/internal-documents/recipients', tenant('settings.manage', (c, tx) => internalDocs.recipients(tx, c.req.query('q'))));
  app.post('/api/internal-documents', tenant('settings.manage', async (c, tx, ctx) => {
    if (Number(c.req.header('content-length') ?? 0) > internalDocs.MAX_BYTES) throw new HttpError(400, 'invalid_document', 'Files can be up to 15 MB.');
    const secure = c.req.query('secure');
    return internalDocs.addDocument(tx, ctx, { name: c.req.query('title'), kind: c.req.query('kind'), secure: secure === undefined ? undefined : secure === '1', fileName: c.req.query('name'), bytes: new Uint8Array(await c.req.arrayBuffer()) }, files);
  }));
  app.patch('/api/internal-documents/:id', tenant('settings.manage', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return internalDocs.updateDocument(tx, ctx, idParam(c, 'document_not_found'), { name: body.name, kind: body.kind, secure: body.secure });
  }));
  app.delete('/api/internal-documents/:id', tenant('settings.manage', async (c, tx, ctx) => { await internalDocs.deleteDocument(tx, ctx, idParam(c, 'document_not_found'), files); }));
  app.get('/api/internal-documents/:id/file', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('settings.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return sendFile(c, await withTenant(db, ctx, (tx) => internalDocs.documentFile(tx, idParam(c, 'document_not_found'), files)));
  });
  app.post('/api/internal-documents/:id/send', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('settings.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const body = await jsonBody(c);
    return c.json(await internalDocs.sendDocument({ db, connectors, files }, ctx, idParam(c, 'document_not_found'), { to: body.to, note: body.note }, originOf(c)));
  });

  app.get('/api/files/:id/file', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return sendFile(c, await withTenant(db, ctx, (tx) => folders.getFile(tx, idParam(c, 'file_not_found'), files)));
  });

  // A photo's preview for the Files grid (src/services/files.js getThumb/putThumb). It never changes once kept, so the
  // browser may keep it 30 days; the caller's company and the file's visibility are checked as for the photo itself.
  app.get('/api/files/:id/thumb', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const thumb = await withTenant(db, ctx, (tx) => folders.getThumb(tx, idParam(c, 'file_not_found'), files));
    return c.body(thumb.bytes, 200, { 'Content-Type': thumb.mime, 'Cache-Control': 'private, max-age=2592000, immutable', 'X-Content-Type-Options': 'nosniff' });
  });
  app.put('/api/files/:id/thumb', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    if (Number(c.req.header('content-length') ?? 0) > folders.MAX_THUMB_BYTES) throw new HttpError(400, 'invalid_file', 'A preview must be a JPEG or WebP picture of up to 300 KB.');
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await withTenant(db, ctx, (tx) => folders.putThumb(tx, idParam(c, 'file_not_found'), files, bytes)));
  });

  // The bytes are removed from storage only after the row is gone for good, with the photo's preview if it has one.
  app.delete('/api/files/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const key = await withTenant(db, ctx, (tx) => folders.deleteFile(tx, ctx, idParam(c, 'file_not_found')));
    await files.delete(key).catch(() => console.error('Stored file not removed'));
    await files.delete(`${key}.thumb`).catch(() => {});
    return c.body(null, 204);
  });

  // --- Connections to outside services (src/services/connections.js) -------------
  // The list is open to everyone who runs jobs because Gmail is personal; the
  // service and row-level security cut it to what each person may use. Tokens
  // are written and cleared on the system path only: the app role cannot read them.
  const connectionPeople = ['settings.manage', 'projects.edit'];
  app.get('/api/dropbox', tenant('settings.manage', (c, tx) => dropbox.copyStatus(tx)));
  // Jobs brought over from a Monday.com board (read-only there; src/services/monday.js).
  // Outside tenant(): Monday is asked first, so no transaction waits on it.
  const mondayPerson = async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('settings.manage') || !ctx.permissions.includes('projects.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return ctx;
  };
  app.get('/api/monday', async (c) => {
    const ctx = await mondayPerson(c);
    return c.json({ boards: await monday.listBoards({ db, connectors }, ctx.companyId), files: await withTenant(db, ctx, (tx) => monday.fileStatus(tx)) });
  });
  app.post('/api/monday/import', async (c) => {
    const ctx = await mondayPerson(c);
    return c.json(await monday.importBoard({ db, connectors }, ctx, (await jsonBody(c)).boardId));
  });
  // The board's files come over a few per request; the screen asks until none are waiting.
  app.post('/api/monday/files', async (c) => c.json(await monday.copyFiles({ db, connectors, files }, await mondayPerson(c))));
  // The check register kept in a Google Sheet (read-only; src/services/sheets.js).
  app.get('/api/sheets', tenant('settings.manage', (c, tx) => sheets.status(tx)));
  app.post('/api/sheets/sync', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('settings.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return c.json(await sheets.importChecks({ db, connectors }, ctx.companyId, ctx.userId));
  });
  // --- Bank feed through Plaid (src/services/plaid.js) ------------------------------------------------
  // Owners only (connections.manage); the bank sign-in itself happens in Plaid's window, never here.
  const syncPlaid = async (companyId, itemId) => {
    try {
      return await withSystem(db, (sys) => bankFeed.syncItem(sys, companyId, itemId, plaid, connectors));
    } catch (err) {
      await withSystem(db, (sys) => sys.query('UPDATE plaid_items SET last_error = $3 WHERE company_id = $1 AND id = $2', [companyId, itemId, String(err.message).slice(0, 300)])).catch(() => {});
      throw err;
    }
  };
  app.get('/api/plaid', tenant('connections.manage', (c, tx) => bankFeed.listItems(tx, plaid)));
  app.post('/api/plaid/link-token', tenant('connections.manage', async (c, tx, ctx) => bankFeed.linkToken(tx, ctx, plaid, (await jsonBody(c).catch(() => ({})))?.consent)));
  // Connect, then the first sync in its own transaction (never one inside the other).
  app.post('/api/plaid/items', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('connections.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const body = await jsonBody(c);
    const id = await withTenant(db, ctx, (tx) => bankFeed.connectItem(tx, ctx, plaid, connectors, body?.publicToken));
    const added = await syncPlaid(ctx.companyId, id).catch(() => 0);
    return c.json({ id, added });
  });
  app.post('/api/plaid/items/:id/sync', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('connections.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const id = idParam(c, 'plaid_not_found');
    // The item must be this company's, seen through the company's own rules first.
    const mine = await withTenant(db, ctx, async (tx) => (await tx.query('SELECT 1 FROM plaid_items WHERE id = $1', [id])).rows.length > 0);
    if (!mine) throw new HttpError(404, 'plaid_not_found');
    return c.json({ added: await syncPlaid(ctx.companyId, id) });
  });
  app.delete('/api/plaid/items/:id', tenant('connections.manage', (c, tx, ctx) => bankFeed.removeItem(tx, ctx, plaid, connectors, idParam(c, 'plaid_not_found'))));

  app.get('/api/connections', tenant(connectionPeople, (c, tx, ctx) => connections.listConnections(tx, ctx, connectors)));
  app.put('/api/connections/:provider', tenant(connectionPeople, async (c, tx, ctx) => connections.saveSettings(tx, ctx, c.req.param('provider'), await jsonBody(c))));
  app.post('/api/connections/:provider/connect', async (c) => {
    const ctx = await tenantContext(c);
    return c.json({ url: await withSystem(db, (sys) => connections.startConnect(sys, ctx, c.req.param('provider'), connectors, originOf(c))) });
  });
  // The outside service sends the browser back here. There is no company
  // header on that request: the company comes from the stored state, which
  // must have been started by this same signed-in person.
  app.get('/api/connections/callback', async (c) => {
    const { user } = await loadIdentity(db, c.get('session'));
    if (!user) throw new HttpError(401, 'unauthenticated');
    try {
      const provider = await connections.finishConnect((fn) => withSystem(db, fn), user.id, { state: c.req.query('state'), code: c.req.query('code'), realmId: c.req.query('realmId') }, connectors, originOf(c));
      return c.redirect(`/#/settings/connections/${provider}`);
    } catch (err) {
      // The kind of failure only (our own error code or the error's class), never the state, code or tokens.
      console.error(`Connection sign-in failed: ${err instanceof HttpError ? `${err.status} ${err.code}` : `${err?.name}: ${String(err?.message).replace(/\w+:\/\/\S+/g, "<address>").slice(0, 160)}`}`);
      return c.redirect('/#/settings/connections/failed');
    }
  });
  // QuickBooks, read-only (src/services/quickbooks.js). Linking and syncing are
  // for the people who manage settings; a job's numbers follow the money rule.
  app.get('/api/quickbooks', tenant('settings.manage', (c, tx) => quickbooks.status(tx)));
  app.post('/api/quickbooks/sync', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('settings.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    return c.json(await quickbooks.syncCompany({ db, connectors }, ctx.companyId, ctx.userId));
  });
  app.put('/api/quickbooks/links/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('settings.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const projectId = idParam(c, 'project_not_found');
    const body = await jsonBody(c);
    await withTenant(db, ctx, (tx) => quickbooks.setLink(tx, ctx, projectId, body));
    // What was copied in under the old link is not this job's any more. People
    // cannot delete copied rows, so the system does, for this company's job only.
    await withSystem(db, async (sys) => {
      await sys.query('DELETE FROM qb_invoices WHERE company_id = $1 AND project_id = $2', [ctx.companyId, projectId]);
      await sys.query('DELETE FROM qb_costs WHERE company_id = $1 AND project_id = $2', [ctx.companyId, projectId]);
    });
    return c.body(null, 204);
  });
  app.get('/api/projects/:id/quickbooks', tenant('financials.view', (c, tx) => quickbooks.jobView(tx, idParam(c, 'project_not_found'))));
  // Reconcile (src/services/reconcile.js): statements against QuickBooks and the
  // check register. Money throughout: seen with financials.view, changed with financials.edit.
  // Money > Statement > Accounts (src/services/bankaccounts.js): each account's balance from the bank and every line.
  app.get('/api/bank-accounts', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const accounts = await withTenant(db, ctx, (tx) => bankAccounts.listAccounts(tx));
    return noStore(c, await bankAccounts.addBalances(accounts, ctx, { db, plaid, connectors }));
  });
  app.get('/api/bank-accounts/:id/lines', tenant('financials.view', (c, tx) => bankAccounts.accountLines(tx, c.req.param('id'), { q: c.req.query('q') ?? '', before: c.req.query('before') ?? '' })));
  app.get('/api/reconcile', tenant('financials.view', (c, tx) => reconcile.overview(tx, c.req.query('month'))));
  app.post('/api/reconcile/accounts', tenant('financials.edit', async (c, tx, ctx) => reconcile.addAccount(tx, ctx, await jsonBody(c))));
  app.post('/api/reconcile/statements', tenant('financials.edit', async (c, tx, ctx) => reconcile.addStatement(tx, ctx, await jsonBody(c))));
  // One statement, with the categories to offer when a line is explained: the company's QuickBooks expense
  // accounts (kept by the QuickBooks sync), the answers already given, and a few for money that is not spending.
  // The QuickBooks list is read as the system after the statement (the connection row is for settings people only).
  app.get('/api/reconcile/statements/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const statement = await withTenant(db, ctx, (tx) => reconcile.getStatement(tx, idParam(c, 'statement_not_found')));
    const fromBooks = await withSystem(db, async (sys) => (await sys.query("SELECT settings->'categories' AS list FROM connections WHERE company_id = $1 AND provider = 'quickbooks'", [ctx.companyId])).rows[0]?.list);
    const used = await withSystem(db, async (sys) => (await sys.query("SELECT DISTINCT category FROM recon_lines WHERE company_id = $1 AND category <> ''", [ctx.companyId])).rows.map((r) => r.category));
    const categories = [...new Set([...(Array.isArray(fromBooks) ? fromBooks : []), ...used, ...reconcile.HOUSE_CATEGORIES].filter((x) => typeof x === 'string' && x))].sort((a, b) => a.localeCompare(b));
    return c.json({ ...statement, categories });
  });
  app.delete('/api/reconcile/statements/:id', tenant('financials.edit', (c, tx, ctx) => reconcile.removeStatement(tx, ctx, idParam(c, 'statement_not_found'))));
  app.post('/api/reconcile/statements/:id/close', tenant('financials.edit', (c, tx, ctx) => reconcile.setClosed(tx, ctx, idParam(c, 'statement_not_found'), true)));
  app.post('/api/reconcile/statements/:id/reopen', tenant('financials.edit', (c, tx, ctx) => reconcile.setClosed(tx, ctx, idParam(c, 'statement_not_found'), false)));
  app.put('/api/reconcile/lines/:id', tenant('financials.edit', async (c, tx, ctx) => reconcile.setLine(tx, ctx, idParam(c, 'line_not_found'), await jsonBody(c))));
  app.delete('/api/connections/:provider', async (c) => {
    const ctx = await tenantContext(c);
    const tellService = await withSystem(db, (sys) => connections.disconnect(sys, ctx, c.req.param('provider'), connectors));
    await tellService();
    return c.body(null, 204);
  });

  // --- Invoicing (its own module; needs Payments and milestones) ----------------
  // Invoices are written by the server, not by the signed-in person's own
  // database access (see src/services/invoices.js), so each route first
  // checks the request the usual way and only then does the system work.

  const invoiceTools = (c) => ({
    withSys: (fn) => withSystem(db, fn),
    mailer,
    origin: originOf(c),
    // The server-only key a client's invoice link is worked out from, so it stays the same on every send
    // (src/services/invoices.js, "How long a link works").
    linkKey: invoiceLinkKey,
    // Once an invoice has gone out the client also gets a text (src/services/sms.js).
    sent: async (ctx, invoice) => {
      const projectId = (await withSystem(db, (sys) => sys.query('SELECT project_id AS id FROM invoices WHERE id = $1 AND company_id = $2', [invoice.id, ctx.companyId]))).rows[0]?.id;
      return text(ctx.companyId, 'invoice_sent', { projectId, values: { number: invoice.number }, occasion: String(invoice.id) });
    },
  });

  app.get('/api/settings/invoicing', tenant('settings.manage', (c, tx) => invoices.getSettings(tx)));

  app.put('/api/settings/invoicing', tenant('settings.manage', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return invoices.updateSettings(tx, ctx, { mode: body.mode, reminderDays: body.reminderDays, nextNumber: body.nextNumber, note: body.note, markupPercent: body.markupPercent });
  }));

  app.get('/api/projects/:id/invoices', tenant('financials.view', (c, tx) => invoices.listInvoices(tx, idParam(c, 'project_not_found'))));
  // Ends an invoice's private link now (owner, 2026-12-13); links otherwise last 7 days from sending.
  app.post('/api/invoices/:id/cancel-link', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const id = idParam(c, 'invoice_not_found');
    // Row-level security decides whether this person can reach the invoice at all.
    const seen = await withTenant(db, ctx, (tx) => tx.query('SELECT id FROM invoices WHERE id = $1', [id]));
    if (seen.rows.length === 0) throw new HttpError(404, 'invoice_not_found');
    return c.json(await withSystem(db, (sys) => invoices.cancelLink(sys, ctx, id)));
  });
  // The company's own view of an invoice (View invoice on a job's Money tab): reach is checked under the person's
  // own access, then the page is read as the system with the company named (invoices.ownView).
  app.get('/api/invoices/:id', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.view')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const id = idParam(c, 'invoice_not_found');
    const seen = await withTenant(db, ctx, (tx) => tx.query('SELECT id FROM invoices WHERE id = $1', [id]));
    if (seen.rows.length === 0) throw new HttpError(404, 'invoice_not_found');
    return c.json(await withSystem(db, (sys) => invoices.ownView(sys, ctx.companyId, id)));
  });
  // A job's tracked emails and its invoice and document page views (the Money tab and a document's page).
  app.get('/api/projects/:id/email-trail', tenant('financials.view', (c, tx) => emailtrack.trail(tx, idParam(c, 'project_not_found'))));
  // Who at the client an invoice or a document for this job can be e-mailed to (the sender picks when there are several).
  app.get('/api/projects/:id/recipients', tenant('financials.view', (c, tx) => invoices.recipients((sql, args) => tx.query(sql, args), idParam(c, 'project_not_found'))));
  // The addresses picked on the screen, when the request carries any ({ to: [...] }); an invoice sent with no body goes to the usual address.
  const chosenRecipients = async (c) => { const body = await c.req.json().catch(() => null); return Array.isArray(body?.to) ? body.to.filter((x) => typeof x === 'string').slice(0, 20) : undefined; };
  // The due date picked in the send panel ({ dueOn: 'YYYY-MM-DD' }); checked in invoices.send. Absent: kept or from terms.
  const chosenDue = async (c) => { const body = await c.req.json().catch(() => null); return body && 'dueOn' in body ? body.dueOn : undefined; };
  // What the send panel's due date starts at: the client's terms counted from today (0065).
  app.get('/api/projects/:id/invoice-due', tenant('financials.view', (c, tx) => invoices.dueDefault((sql, args) => tx.query(sql, args), idParam(c, 'project_not_found'))));

  // Sends the invoice for one payment line, raising it first if it has none
  // (change orders and lines not tied to a step are invoiced this way).
  app.post('/api/payments/:id/invoice', outboundCapped(1, async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    // Row-level security decides whether this person can reach the line at all.
    const paymentId = await withTenant(db, ctx, (tx) => invoices.paymentInReach(tx, idParam(c, 'payment_not_found')));
    const invoice = await withSystem(db, (sys) => invoices.raiseForPayment(sys, ctx, paymentId));
    return c.json(await invoices.sendAndEmail(invoiceTools(c), ctx, invoice.id, await chosenRecipients(c), await chosenDue(c)));
  }));

  // Sends the invoice for the whole job (contract and change orders together), raising it first if the job has none.
  // A payment confirmation to the people picked in Record a payment (src/services/invoices.js sendPaymentReceipt).
  // Not tied to the invoicing module: any company that records payments can confirm them.
  app.post('/api/projects/:id/payment-receipt', outboundCapped(async (c) => { const b = await c.req.json().catch(() => null); return Array.isArray(b?.to) ? Math.min(b.to.length, 20) : 1; }, async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const projectId = await withTenant(db, ctx, (tx) => invoices.projectInReach(tx, idParam(c, 'project_not_found')));
    const body = await jsonBody(c);
    return c.json(await invoices.sendPaymentReceipt(invoiceTools(c), ctx, projectId, { to: body.to, amountCents: body.amountCents, receivedOn: body.receivedOn, method: body.method, reference: body.reference }));
  }));

  app.post('/api/projects/:id/invoice', outboundCapped(1, async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('financials.edit')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    if (!ctx.modules.includes('invoicing')) throw new HttpError(403, 'module_off', 'Invoicing is not switched on.');
    // Row-level security decides whether this person can reach the job at all.
    const projectId = await withTenant(db, ctx, (tx) => invoices.projectInReach(tx, idParam(c, 'project_not_found')));
    const invoice = await withSystem(db, (sys) => invoices.raiseForJob(sys, ctx, projectId));
    return c.json(await invoices.sendAndEmail(invoiceTools(c), ctx, invoice.id, await chosenRecipients(c), await chosenDue(c)));
  }));

  // --- Templates (Settings > Templates; part of the documents module) -----------
  // Read by people who set up the company or who send documents; changed only
  // by people who manage settings. Row-level security repeats both rules.

  app.get('/api/templates', tenant(['settings.manage', 'financials.view'], (c, tx) => templates.listTemplates(tx)));

  const templateInput = (body) => ({ name: body.name, docKind: body.docKind, subject: body.subject, body: body.body });

  app.post('/api/templates', tenant('settings.manage', async (c, tx, ctx) => templates.createTemplate(tx, ctx, templateInput(await jsonBody(c)))));

  app.patch('/api/templates/:id', tenant('settings.manage', async (c, tx, ctx) =>
    templates.updateTemplate(tx, ctx, idParam(c, 'template_not_found'), templateInput(await jsonBody(c)))));

  app.delete('/api/templates/:id', tenant('settings.manage', async (c, tx, ctx) => {
    await templates.deleteTemplate(tx, ctx, idParam(c, 'template_not_found'));
  }));

  // --- Company details (Settings) --------------------------------------------
  // Reading needs settings.manage; changing is owner-only (checked in the
  // service and by row-level security).

  app.get('/api/company', tenant('settings.manage', (c, tx) => getCompany(tx)));

  // The company's logo (0044): sent as the picture's raw bytes; an owner changes it, the settings people see it.
  app.put('/api/company/logo', tenant('settings.manage', async (c, tx, ctx) => {
    if (Number(c.req.header('content-length') ?? 0) > MAX_LOGO_BYTES) throw new HttpError(400, 'invalid_logo', 'The logo can be up to 1 MB.');
    return saveLogo(tx, files, ctx, new Uint8Array(await c.req.arrayBuffer()));
  }));
  app.delete('/api/company/logo', tenant('settings.manage', (c, tx, ctx) => removeLogo(tx, files, ctx)));
  app.get('/api/company/logo', async (c) => {
    const ctx = await tenantContext(c);
    if (!ctx.permissions.includes('settings.manage')) throw new HttpError(403, 'forbidden', 'Your role does not allow this.');
    const logo = await withTenant(db, ctx, (tx) => readLogo((sql, args) => tx.query(sql, args), files, ctx.companyId));
    if (!logo) throw new HttpError(404, 'logo_not_found');
    return new Response(logo.bytes, { headers: { 'content-type': logo.mime, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' } });
  });

  app.patch('/api/company', tenant('settings.manage', async (c, tx, ctx) => {
    const body = await jsonBody(c);
    return updateCompany(tx, ctx, {
      companyName: body.companyName,
      phone: body.phone,
      addressLine: body.addressLine,
      city: body.city,
      region: body.region,
      postalCode: body.postalCode,
      licenseNumber: body.licenseNumber,
      trade: body.trade,
    });
  }));

  // --- Board labels ----------------------------------------------------------

  app.get('/api/settings/statuses', tenant('projects.view', (c, tx) => settings.listStatusOptions(tx)));

  app.post('/api/settings/statuses', tenant('settings.manage', async (c, tx, ctx) =>
    settings.createStatusOption(tx, ctx, await jsonBody(c))));

  app.patch('/api/settings/statuses/:id', tenant('settings.manage', async (c, tx, ctx) =>
    settings.updateStatusOption(tx, ctx, idParam(c, 'status_not_found'), await jsonBody(c))));

  app.delete('/api/settings/statuses/:id', tenant('settings.manage', async (c, tx, ctx) => {
    await settings.deleteStatusOption(tx, ctx, idParam(c, 'status_not_found'));
  }));

  // --- Audit log -------------------------------------------------------------

  app.get('/api/audit', tenant('audit.view', (c, tx) => listAudit(tx, { limit: c.req.query('limit') })));

  return app;
}
