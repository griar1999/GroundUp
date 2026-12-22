// src/auth/routes.js
// Sign-in, sign-up and sign-out through WorkOS, and the hook that tells the
// API who is signed in. Mounted by src/app.js when it is given an `auth`
// object; built by createAuth() in the worker entry (src/worker.js).
//
// Routes (none of them under /api, so the API's sign-in check does not apply):
//   GET  /auth/login      send the browser to the WorkOS sign-in page
//                         (?remember=1 keeps this device signed in for 30 days)
//   GET  /auth/signup     same page, opened on "create account" (reached from an invitation)
//   POST /auth/forgot     asks WorkOS to e-mail a password-reset link
//   GET/POST /auth/text   the code texted (./text-codes.js) or e-mailed (0078) after a password when there is no authenticator app
//   POST /auth/text/resend  a new code
//   POST /auth/text/switch  send the code by e-mail instead of text, or the other way round (0078)
//   GET  /auth/callback   WorkOS sends the browser back here with a one-time code
//   POST /auth/logout     end our session and the WorkOS session (JSON
//                         { redirect } when the caller asks for JSON)
//   POST /auth/logout-everywhere   end every session of this person, on every device
//   GET  /auth/security            the Security screen: how they signed in, texted-code number, authenticator apps
//   POST /auth/security/authenticator         start setting up an authenticator app (QR code)
//   POST /auth/security/authenticator/verify  confirm it with its first code; replaces any older app
//   DELETE /auth/security/authenticator/:id   remove one
//   (Changing the texted-code number is /api/me/phone in src/app.js.)
//
// Reads/writes: sessions table through src/auth/sessions.js. Talks to WorkOS
// through src/auth/workos.js. Applies the two-factor rule in
// src/auth/two-factor.js before any session exists.
//
// Security decisions:
//   * Cookies are HttpOnly (page scripts cannot read them), Secure on https,
//     and SameSite=Lax so the WorkOS redirect back to us still carries them.
//     On https the session cookie uses the __Host- prefix, which makes the
//     browser refuse a copy set by any other subdomain.
//   * `state` ties the callback to the browser that started the sign-in, so an
//     attacker cannot plant their own account in someone else's browser.
//   * A sign-in that fails the email or two-factor checks gets no session, and
//     the WorkOS session is ended so the next attempt starts clean.
//   * After sign-in we only ever redirect to our own "/" . No redirect target
//     is taken from the request.

import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HttpError } from '../errors.js';
import { createSession, findSession, revokeSession, revokeAllSessions, recentSignIn, randomToken, sha256Hex, createPendingSession, findPendingSession, confirmPendingSession, newSignInCode, setPendingCode, checkPendingCode } from './sessions.js';
import { recordAudit } from '../services/audit.js';
import { withSystem } from '../db/tenant.js';
import { e164 } from '../services/sms.js';
import { checkTwoFactor } from './two-factor.js';

const LOGIN_COOKIE = 'gu_login';
const LOGIN_COOKIE_SECONDS = 10 * 60;

const isHttps = (url) => new URL(url).protocol === 'https:';
const sessionCookieName = (url) => (isHttps(url) ? '__Host-gu_session' : 'gu_session');
// The sign-in cookie gets the same __Host- prefix on https: a browser then only accepts it from this exact host over
// a secure connection, so another site on the same parent domain cannot plant one and steer someone into its own account.
const loginCookieName = (url) => (isHttps(url) ? `__Host-${LOGIN_COOKIE}` : LOGIN_COOKIE);

function cookieOptions(url, maxAge) {
  return { path: '/', httpOnly: true, secure: isHttps(url), sameSite: 'Lax', maxAge };
}

/** base64url(SHA-256(verifier)), the PKCE challenge format WorkOS expects. */
async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Compares two secrets without leaking, through timing, how much of them matched. */
async function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return (await sha256Hex(a)) === (await sha256Hex(b));
}

/** The provider's session id lives in the `sid` claim of its access token. */
function providerSessionId(accessToken) {
  // No signature check needed: we received this token directly from WorkOS
  // over TLS in answer to a request made with our API key, and we use it only
  // to know which WorkOS session to end at sign-out.
  try {
    const payload = accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload)).sid ?? '';
  } catch {
    return '';
  }
}

const PAGE_HEAD = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Tectura sign-in</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5">';
// Back to the welcome page, not straight to sign-in: someone who came from an invitation still has it there (kept in
// the tab's sessionStorage), so the next try carries the invitation and its mobile number again.
const PAGE_FOOT = '<p><a href="/">Try again</a></p></body></html>';

// Fixed text only. Nothing from the request or from WorkOS is placed in these
// pages, so they cannot be used to inject markup.
const FAILURE_PAGES = {
  no_second_factor: ['Two-factor sign-in is required', 'Your account has no second step yet, and no sign-in code could be texted or e-mailed to you. Ask your company owner to put your mobile number on your Team profile, or set up an authenticator app or a passkey when you sign in.'],
  code_not_sent: ['The code could not be sent', 'The text with your sign-in code did not go out. Wait a minute and sign in again.'],
  code_expired: ['That code can no longer be used', 'The code is too old or was tried too many times. Sign in again for a new one.'],
  sign_in_method_not_allowed: ['That sign-in method is not available', 'Please sign in with a passkey, or with your email and password plus your authenticator app code.'],
  impersonation_not_allowed: ['Sign-in not allowed', 'This kind of sign-in is not permitted in Tectura.'],
  email_not_verified: ['Confirm your email first', 'Your email address has not been confirmed yet. Check your inbox for the confirmation message, then sign in again.'],
  sign_in_failed: ['Sign-in did not complete', 'Something interrupted the sign-in. No account details were changed.'],
};

/**
 * @param {{ db: object, workos: object }} deps workos is createWorkos() from ./workos.js
 * @returns {{ resolveSession: (req: Request) => Promise<object|null>, mount: (app: object) => void }}
 */
// The waiting-for-a-text-code cookie (see createPendingSession in ./sessions.js): its own name, HttpOnly, 10 minutes.
const PENDING_COOKIE = 'gu_pending';
const pendingCookieName = (url) => (isHttps(url) ? `__Host-${PENDING_COOKIE}` : PENDING_COOKIE);

/**
 * Where a sign-in code is texted, as +15551234567, or null when there is nowhere safe to send it (security review,
 * 2026-12-10: the second factor must not be steerable by anyone but the person):
 *   1. the number the person proved by signing in with a texted code before (users.signin_mobile, 0062);
 *   2. otherwise, if they belong to a company, the Team profile mobile of their OLDEST active membership only (never
 *      "the first number found" across companies, which another company could set);
 *   3. otherwise, not a member anywhere yet: the mobile on the invitation whose link they opened to sign up
 *      (inviteHash, the sha256 of its token, carried through sign-in in our own cookie), matched on their confirmed
 *      e-mail; or the platform admin's invitation to start a company (company-invites.js).
 * An invitation found only by e-mail, from any company, is never used: any owner can invite any address.
 */
export async function signInMobile(db, subject, email, inviteHash = '') {
  return withSystem(db, async (tx) => {
    const user = (await tx.query('SELECT id, signin_mobile FROM users WHERE auth_subject = $1', [subject])).rows[0];
    if (user?.signin_mobile) return e164(user.signin_mobile);
    const oldest = user && (await tx.query("SELECT mobile FROM memberships WHERE user_id = $1 AND status = 'active' ORDER BY created_at LIMIT 1", [user.id])).rows[0];
    if (oldest) return e164(oldest.mobile);
    const clean = String(email ?? '').trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(inviteHash)) {
      const inv = (await tx.query("SELECT mobile FROM invitations WHERE token_hash = $1 AND lower(email) = $2 AND accepted_at IS NULL AND expires_at > now() AND mobile <> ''", [inviteHash, clean])).rows[0];
      if (inv) return e164(inv.mobile);
    }
    // Without the link (owner, 2026-12-11: a first try that stopped at the text, then "Sign in" from anywhere, left
    // the person with no way in): the confirmed e-mail's pending invitation, but only when there is exactly one
    // number on offer. Two companies inviting the same address with different numbers is the case the security
    // review guarded against (another company must not decide where the code goes), so then the link is still needed.
    if (clean) {
      const pending = (await tx.query("SELECT DISTINCT mobile FROM invitations WHERE lower(email) = $1 AND accepted_at IS NULL AND expires_at > now() AND mobile <> ''", [clean])).rows;
      if (pending.length === 1) return e164(pending[0].mobile);
    }
    // The platform admin's invitation to start a company (company-invites.js pendingCompanyInvite, in this transaction).
    const start = clean && (await tx.query('SELECT mobile FROM company_invites WHERE lower(email) = $1 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1', [clean])).rows[0];
    return start ? e164(start.mobile) : null;
  });
}

/**
 * Points an existing Tectura person at a new sign-in account with the same confirmed e-mail, when the new account
 * is not linked to anyone yet and exactly one person has that e-mail. Their companies, sign-in phone and everything
 * else stay as they were, so the second step (their confirmed phone) still applies. Otherwise nothing changes.
 */
export async function relinkByEmail(db, subject, email) {
  const clean = String(email ?? '').trim().toLowerCase();
  if (!clean || !subject) return false;
  return withSystem(db, async (tx) => {
    if ((await tx.query('SELECT 1 FROM users WHERE auth_subject = $1', [subject])).rows.length) return false;
    const same = (await tx.query('SELECT id FROM users WHERE lower(email) = $1', [clean])).rows;
    if (same.length !== 1) return false;
    await tx.query('UPDATE users SET auth_subject = $2 WHERE id = $1', [same[0].id, subject]);
    console.log('Sign-in account relinked by confirmed e-mail');
    return true;
  });
}

/**
 * Whether this sign-in must have a second step before anyone is let in: yes for someone who has confirmed a sign-in
 * phone (from then on it is always used), and for owners and office people, or anyone invited as one or invited to
 * start a company. Crew, project managers and outside collaborators who have not confirmed a phone yet: no (they
 * confirm it inside Tectura, see /api/me/phone). `email` is one the sign-in service has confirmed.
 */
export async function secondStepRequired(db, subject, email) {
  return withSystem(db, async (tx) => {
    const user = (await tx.query('SELECT id, signin_mobile FROM users WHERE auth_subject = $1', [subject])).rows[0];
    if (user?.signin_mobile) return true;
    const roles = user ? (await tx.query("SELECT role::text AS role FROM memberships WHERE user_id = $1 AND status = 'active'", [user.id])).rows.map((r) => r.role) : [];
    const clean = String(email ?? '').trim().toLowerCase();
    const invited = clean ? (await tx.query('SELECT role::text AS role FROM invitations WHERE lower(email) = $1 AND accepted_at IS NULL AND expires_at > now()', [clean])).rows.map((r) => r.role) : [];
    const starting = clean && (await tx.query('SELECT 1 FROM company_invites WHERE lower(email) = $1 AND used_at IS NULL AND expires_at > now() LIMIT 1', [clean])).rows.length > 0;
    if (starting || [...roles, ...invited].some((r) => r === 'owner' || r === 'office')) return true;
    // Only someone Tectura expects (a crew-type member, or invited as one) comes in first; anyone else still needs
    // a second step, as before.
    return roles.length + invited.length === 0;
  });
}

/** Keeps the number a texted code was just accepted on as the person's own sign-in number, if they had none. */
async function rememberSignInMobile(db, { subject, email, name }, mobile) {
  await withSystem(db, (tx) => tx.query(
    `INSERT INTO users (auth_subject, email, full_name, signin_mobile) VALUES ($1, $2, $3, $4)
     ON CONFLICT (auth_subject) DO UPDATE SET signin_mobile = CASE WHEN users.signin_mobile = '' THEN EXCLUDED.signin_mobile ELSE users.signin_mobile END`,
    [subject, String(email ?? '').trim().toLowerCase(), String(name ?? '').trim(), mobile],
  ));
}

/** The page that asks for the texted code. Only fixed words and the last two digits of the number are shown. */
// The sign-in code page. `w.channel` is how this code went out: 'text' (the mobile on the person's profile, Twilio
// Verify) or 'email' (their confirmed sign-in e-mail, 0078). `other` is the channel the person may switch to, if any.
// Only the last two digits of the number, or a masked address, are shown.
function codePage(w, other, problem = '') {
  const where = w.channel === 'email'
    ? `We e-mailed a 6-digit code to ${maskEmail(w.row.email)}.`
    : `We texted a 6-digit code to your mobile ending in ${w.mobile.slice(-2)}.`;
  const button = 'min-height:40px;border:1px solid #dbe1d1;border-radius:10px;background:#fff;padding:0 14px';
  return `${PAGE_HEAD}<h1 style="font-size:1.25rem">Enter your sign-in code</h1>`
    + `<p>${where}</p>`
    + (problem ? `<p role="alert" style="color:#b42318">${problem}</p>` : '')
    + '<form method="post" action="/auth/text"><label style="display:grid;gap:6px;font-weight:600">Code'
    + '<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="10" required autofocus style="font-size:1.5rem;letter-spacing:.2em;padding:10px;min-height:40px;border:1px solid #dbe1d1;border-radius:10px"></label>'
    + '<button type="submit" style="margin-top:12px;min-height:44px;width:100%;border:0;border-radius:10px;background:#f47722;color:#fff;font-size:1rem;font-weight:700">Sign in</button></form>'
    + '<div style="margin-top:12px;display:flex;flex-wrap:wrap;gap:8px">'
    + `<form method="post" action="/auth/text/resend"><button type="submit" style="${button}">${w.channel === 'email' ? 'E-mail me a new code' : 'Text me a new code'}</button></form>`
    + (other ? `<form method="post" action="/auth/text/switch"><button type="submit" style="${button}">${other === 'email' ? 'E-mail me a code instead' : 'Text me a code instead'}</button></form>` : '')
    + '</div>'
    + PAGE_FOOT;
}

// "b•••@tecturainc.com": enough for the person to recognise their address, not enough to read it off a screen.
function maskEmail(email) {
  const [name, domain] = String(email ?? '').split('@');
  return domain ? `${name.slice(0, 1)}•••@${domain}` : 'your e-mail';
}

// mobileFor(subject, email, inviteHash): where a sign-in code is texted (signInMobile above). `email` is always one
// the sign-in service has confirmed (callback refuses unverified addresses), which the invitation matches rely on.
// mailer: sends e-mailed sign-in codes; in production companyMailer (src/services/companymail.js): the company's Gmail
// sending mailbox, else Resend. send(message, companyId). Without it only texted codes are offered.
export function createAuth({ db, workos, textCodes = null, mailer = null, mobileFor = (subject, email, inviteHash) => signInMobile(db, subject, email, inviteHash) }) {
  // `note` is a fixed sentence chosen here (never anything from the request), shown under the reason.
  const fail = (c, reason, status = 403, note = '') => {
    const [title, text] = FAILURE_PAGES[reason] ?? FAILURE_PAGES.sign_in_failed;
    c.header('Cache-Control', 'no-store');
    return c.html(`${PAGE_HEAD}<h1 style="font-size:1.25rem">${title}</h1><p>${text}</p>${note ? `<p style="color:#5a6368">${note}</p>` : ''}${PAGE_FOOT}`, status);
  };
  // Why a text did not go out, in words and with Twilio's reference number (as Tobi shows it), so it explains itself.
  const notSentNote = () => {
    const code = textCodes?.lastError?.();
    if (!Number.isInteger(code)) return '';
    if (code === 21608) return `This number cannot get texts from your company's texting account yet: that account may only text numbers it has verified. Ask your company owner. (Twilio reference: ${code})`;
    if (code === 60605 || code === 60410) return `Texts to this number are blocked by your company's texting settings. Ask your company owner. (Twilio reference: ${code})`;
    return `Twilio reference: ${code}.`;
  };

  // E-mails a fresh code for a waiting sign-in to the person's confirmed sign-in address. False if it did not go out.
  const sendEmailCode = async (token, email) => {
    if (!mailer?.configured) return false;
    const code = newSignInCode();
    if (!(await setPendingCode(db, token, code))) return false;
    // From the company's own sending mailbox when it has one (src/services/companymail.js), as its other e-mails are:
    // the person's first company still active. Someone with no company yet gets it from the fallback sender.
    const company = (await withSystem(db, (tx) => tx.query(
      `SELECT m.company_id FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE lower(u.email) = lower($1) AND m.status = 'active' ORDER BY m.created_at LIMIT 1`,
      [email],
    ))).rows[0]?.company_id ?? null;
    return mailer.send({
      to: email,
      subject: `Your Tectura sign-in code: ${code}`,
      text: `Your Tectura sign-in code is ${code}.\n\nIt works for 10 minutes. If you did not just try to sign in to Tectura, change your password.`,
    }, company);
  };

  const start = (screenHint) => async (c) => {
    const state = randomToken();
    const verifier = randomToken();
    // "Remember me" travels in our own HttpOnly cookie,
    // not through WorkOS, so nothing on the way back can switch it on. It only
    // lengthens the session; two-factor is still required to get one.
    const remember = c.req.query('remember') === '1' ? '1' : '0';
    // The invitation link the person came from (?invite=<its token>), kept only as its sha256: it decides where a
    // brand-new person's first sign-in code may be texted (signInMobile). Anything else in that field is dropped.
    const invite = /^[0-9a-f]{64}$/.test(c.req.query('invite') ?? '') ? await sha256Hex(c.req.query('invite')) : '';
    setCookie(c, loginCookieName(c.req.url), `${state}.${verifier}.${remember}.${invite}`, cookieOptions(c.req.url, LOGIN_COOKIE_SECONDS));
    c.header('Cache-Control', 'no-store');
    return c.redirect(
      workos.authorizeUrl({
        redirectUri: new URL('/auth/callback', c.req.url).toString(),
        state,
        codeChallenge: await pkceChallenge(verifier),
        screenHint,
      }),
      302,
    );
  };

  async function callback(c) {
    const [expectedState, verifier, remember, inviteHash = ''] = (getCookie(c, loginCookieName(c.req.url)) ?? '').split('.');
    deleteCookie(c, loginCookieName(c.req.url), { path: '/', secure: isHttps(c.req.url) });
    const code = c.req.query('code');
    if (!code || !verifier || !(await sameSecret(expectedState, c.req.query('state')))) {
      return fail(c, 'sign_in_failed', 400);
    }

    let signIn;
    try {
      signIn = await workos.exchangeCode({
        code,
        codeVerifier: verifier,
        ipAddress: c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      });
    } catch (err) {
      console.error('WorkOS code exchange failed', err?.status, err?.code);
      return fail(c, 'sign_in_failed', 400);
    }

    const sid = providerSessionId(signIn.accessToken);
    // Ends the WorkOS session for a refused sign-in. Best effort: the refusal
    // stands either way because we never created a session of our own.
    const refuse = async (reason, note = '') => {
      if (sid) await workos.revokeSession(sid).catch(() => {});
      return fail(c, reason, 403, note);
    };

    const user = signIn.user;
    if (!user?.id || !user?.email) return refuse('sign_in_failed');
    // Invitations are matched on email (src/services/members.js), so an
    // unconfirmed address must never count as proof of who someone is.
    if (user.email_verified !== true) return refuse('email_not_verified');
    // A new sign-in account for someone Tectura already knows (moving from the WorkOS staging environment to
    // production gives everyone a new WorkOS user id): the person is matched by their confirmed e-mail.
    await relinkByEmail(db, user.id, user.email);

    let factors = [];
    if (signIn.authenticationMethod !== 'Passkey') {
      try {
        factors = await workos.listAuthFactors(user.id);
      } catch (err) {
        console.error('WorkOS factor lookup failed', err?.status, err?.code);
        return refuse('sign_in_failed');
      }
    }
    const twoFactor = checkTwoFactor({ method: signIn.authenticationMethod, impersonated: signIn.impersonated, factors });
    // A password sign-in with no authenticator app can still finish with a code texted to the mobile number on the
    // person's Team profile (Twilio Verify, ./text-codes.js). Nothing else is let through this way.
    // Crew first (owner, 2026-12-11, as Tobi does): someone who has never confirmed a sign-in phone and is not an
    // owner or office person (nor invited as one) comes in on their password, and confirms their phone inside
    // Tectura afterwards (/api/me/phone). From then on a code is texted at every sign-in. Owners and office people
    // (who run the money and settings) still need the second step from their very first sign-in.
    let firstIn = false;
    if (!twoFactor.ok && twoFactor.reason === 'no_second_factor') firstIn = !(await secondStepRequired(db, user.id, user.email));
    // The second step without an authenticator app (owner, 2026-12-22: the app is an option, not a requirement): a code
    // texted to the mobile on the person's profile, or e-mailed to their confirmed sign-in address when there is no
    // mobile or the text cannot go out. The person can switch between the two on the code page.
    if (!firstIn && !twoFactor.ok && twoFactor.reason === 'no_second_factor') {
      const mobile = textCodes?.configured ? await mobileFor(user.id, user.email, inviteHash) : null;
      if (mobile || mailer?.configured) {
        const pendingToken = await createPendingSession(db, {
          subject: user.id,
          email: user.email,
          name: [user.first_name, user.last_name].filter(Boolean).join(' '),
          authMethod: signIn.authenticationMethod,
          providerSessionId: sid,
          remember: remember === '1',
        });
        let channel = mobile ? 'text' : 'email';
        let fellBack = false;
        if (channel === 'text' && !(await textCodes.start(mobile))) {
          if (!mailer?.configured) { await revokeSession(db, pendingToken); return refuse('code_not_sent', notSentNote()); }
          channel = 'email';
          fellBack = true;
        }
        if (channel === 'email' && !(await sendEmailCode(pendingToken, user.email))) {
          await revokeSession(db, pendingToken);
          return refuse('code_not_sent');
        }
        // The invitation's hash and the channel ride with the waiting sign-in, so the code page and a resend use the
        // same number or address.
        setCookie(c, pendingCookieName(c.req.url), `${pendingToken}.${inviteHash}.${channel}`, cookieOptions(c.req.url, 10 * 60));
        c.header('Cache-Control', 'no-store');
        return c.redirect(fellBack ? '/auth/text?fallback=1' : '/auth/text', 302);
      }
    }
    if (!twoFactor.ok && !firstIn) return refuse(twoFactor.reason);

    const { token, maxAgeSeconds } = await createSession(db, {
      subject: user.id,
      email: user.email,
      name: [user.first_name, user.last_name].filter(Boolean).join(' '),
      authMethod: signIn.authenticationMethod,
      providerSessionId: sid,
      remember: remember === '1',
    });
    setCookie(c, sessionCookieName(c.req.url), token, cookieOptions(c.req.url, maxAgeSeconds));
    c.header('Cache-Control', 'no-store');
    return c.redirect('/', 302);
  }

  // The texted-code step. Each handler starts from the waiting cookie; without a live waiting sign-in it goes
  // back to the start. POSTs refuse other sites, like sign-out does.
  const sameSite = (c) => { const origin = c.req.header('origin'); return !origin || new URL(origin).host === new URL(c.req.url).host; };
  const waiting = async (c) => {
    const [token, inviteHash = '', saved = 'text'] = (getCookie(c, pendingCookieName(c.req.url)) ?? '').split('.');
    const row = await findPendingSession(db, token);
    if (!row) return null;
    const channel = saved === 'email' ? 'email' : 'text';
    const mobile = textCodes?.configured ? await mobileFor(row.subject, row.email, inviteHash) : null;
    if (channel === 'text' && !mobile) return null;
    return { token, row, mobile, channel, inviteHash };
  };
  // The channel this waiting sign-in may switch to: e-mail from a text when e-mail can be sent, a text from e-mail
  // when the person has a mobile on their profile.
  const otherChannel = (w) => (w.channel === 'text' ? (mailer?.configured ? 'email' : null) : (w.mobile ? 'text' : null));
  const endWaiting = async (c, w, reason) => {
    await revokeSession(db, w.token);
    if (w.row.providerSessionId) await workos.revokeSession(w.row.providerSessionId).catch(() => {});
    deleteCookie(c, pendingCookieName(c.req.url), { path: '/', secure: isHttps(c.req.url) });
    return fail(c, reason);
  };
  const codeScreen = (c, w, problem, status = 200) => { c.header('Cache-Control', 'no-store'); return c.html(codePage(w, otherChannel(w), problem), status); };

  async function textPage(c) {
    const w = await waiting(c);
    if (!w) return c.redirect('/auth/login', 302);
    // A fixed sentence, never text from the request: the callback set ?fallback=1 when the text did not go out.
    return codeScreen(c, w, c.req.query('fallback') === '1' && w.channel === 'email' ? 'The text could not be sent, so we e-mailed your code instead.' : '');
  }

  async function textCheck(c) {
    if (!sameSite(c)) throw new HttpError(403, 'cross_site_request');
    const w = await waiting(c);
    if (!w) return c.redirect('/auth/login', 303);
    const form = await c.req.parseBody().catch(() => ({}));
    const code = String(form.code ?? '').replace(/\s/g, '');
    const answer = w.channel === 'email' ? await checkPendingCode(db, w.token, code) : await textCodes.check(w.mobile, code);
    if (answer === 'expired') return endWaiting(c, w, 'code_expired');
    if (answer !== 'approved') return codeScreen(c, w, `That code is not right. Check the ${w.channel === 'email' ? 'e-mail' : 'text'} and try again.`, 400);
    const session = await confirmPendingSession(db, w.token, w.channel);
    // A texted code proves the number: it becomes the person's own sign-in number (0062), if they had none.
    if (session && w.channel === 'text') await rememberSignInMobile(db, w.row, w.mobile);
    if (!session) return c.redirect('/auth/login', 303);
    deleteCookie(c, pendingCookieName(c.req.url), { path: '/', secure: isHttps(c.req.url) });
    setCookie(c, sessionCookieName(c.req.url), session.token, cookieOptions(c.req.url, session.maxAgeSeconds));
    c.header('Cache-Control', 'no-store');
    return c.redirect('/', 303);
  }

  async function textResend(c) {
    if (!sameSite(c)) throw new HttpError(403, 'cross_site_request');
    const w = await waiting(c);
    if (!w) return c.redirect('/auth/login', 303);
    // Twilio limits how often one number gets codes; a refusal there is shown, not hidden.
    const sent = w.channel === 'email' ? await sendEmailCode(w.token, w.row.email) : await textCodes.start(w.mobile);
    if (!sent) return codeScreen(c, w, 'A new code could not be sent just now. Wait a minute and try again.', 429);
    return codeScreen(c, w, 'A new code is on its way.');
  }

  // "E-mail me a code instead" / "Text me a code instead": sends a code on the other channel and remembers it.
  async function textSwitch(c) {
    if (!sameSite(c)) throw new HttpError(403, 'cross_site_request');
    const w = await waiting(c);
    if (!w) return c.redirect('/auth/login', 303);
    const other = otherChannel(w);
    if (!other) return codeScreen(c, w);
    const next = { ...w, channel: other };
    const sent = other === 'email' ? await sendEmailCode(w.token, w.row.email) : await textCodes.start(w.mobile);
    if (!sent) return codeScreen(c, w, 'That code could not be sent just now. Wait a minute and try again.', 429);
    setCookie(c, pendingCookieName(c.req.url), `${w.token}.${w.inviteHash}.${other}`, cookieOptions(c.req.url, 10 * 60));
    return codeScreen(c, next);
  }

  async function logout(c) {
    // Same cross-site guard as the API: another website must not be able to
    // sign someone out by submitting a hidden form.
    const origin = c.req.header('origin');
    if (origin && new URL(origin).host !== new URL(c.req.url).host) throw new HttpError(403, 'cross_site_request');

    const name = sessionCookieName(c.req.url);
    const sid = await revokeSession(db, getCookie(c, name));
    deleteCookie(c, name, { path: '/', secure: isHttps(c.req.url) });
    c.header('Cache-Control', 'no-store');
    const home = new URL('/', c.req.url).toString();
    // Going through WorkOS ends its hosted session too; otherwise the next
    // "sign in" would silently reuse it without asking for credentials.
    const next = sid ? workos.logoutUrl({ sessionId: sid, returnTo: home }) : home;
    // The screens sign out with fetch and then navigate themselves, because a
    // script cannot read where a redirect response points. A plain form post
    // still gets the redirect.
    if ((c.req.header('accept') ?? '').includes('application/json')) return c.json({ redirect: next });
    return c.redirect(next, 303);
  }

  // Same cross-site guard as the API (sameSite above): another website must not be able to submit these for someone.
  const guard = (c) => { if (!sameSite(c)) throw new HttpError(403, 'cross_site_request'); };

  // "Sign out everywhere": for a lost phone or a shared computer. Every Tectura session of this person ends, then
  // the WorkOS ones (best effort: ours are already gone, which is what the API checks).
  async function logoutEverywhere(c) {
    guard(c);
    const name = sessionCookieName(c.req.url);
    const session = await findSession(db, getCookie(c, name));
    if (!session) throw new HttpError(401, 'not_signed_in');
    const sids = await revokeAllSessions(db, getCookie(c, name));
    await Promise.all(sids.map((sid) => workos.revokeSession(sid).catch(() => {})));
    await auditOwn(session.subject, 'sessions.revoked_all', `${sids.length || 1} session(s)`);
    deleteCookie(c, name, { path: '/', secure: isHttps(c.req.url) });
    c.header('Cache-Control', 'no-store');
    return c.json({ redirect: new URL('/', c.req.url).toString() });
  }

  // Security changes are written to the audit log of the person's oldest company (there may be none yet).
  async function auditOwn(subject, action, target) {
    await withSystem(db, async (tx) => {
      const row = (await tx.query(
        "SELECT m.company_id, u.id FROM users u JOIN memberships m ON m.user_id = u.id AND m.status = 'active' WHERE u.auth_subject = $1 ORDER BY m.created_at LIMIT 1",
        [subject],
      )).rows[0];
      if (row) await recordAudit(tx, { companyId: row.company_id, actorUserId: row.id, action, target });
    });
  }

  // The signed-in person for the Security routes, from our own cookie only. `fresh` also needs a sign-in within the
  // last 10 minutes (sessions.js recentSignIn).
  async function securitySession(c, { fresh = false } = {}) {
    c.header('Cache-Control', 'no-store');
    const session = await findSession(db, getCookie(c, sessionCookieName(c.req.url)));
    if (!session?.mfa) throw new HttpError(401, 'not_signed_in');
    if (fresh && !recentSignIn(session)) throw new HttpError(403, 'sign_in_again', 'For your safety, sign out and back in, then make this change within 10 minutes.');
    return session;
  }

  const TOTP_COOKIE = 'gu_totp';

  async function securityStatus(c) {
    const session = await securitySession(c);
    const factors = await workos.listAuthFactors(session.subject).catch(() => null);
    const user = (await withSystem(db, (tx) => tx.query('SELECT signin_mobile FROM users WHERE auth_subject = $1', [session.subject]))).rows[0];
    const [first, second] = String(session.authMethod ?? '').split('+');
    return c.json({
      // How this session signed in: Passkey, Password with an authenticator app, or Password with a texted code.
      signedInWith: first === 'Passkey' ? 'passkey' : second === 'Text' ? 'text' : second === 'Email' ? 'email' : 'authenticator',
      recent: recentSignIn(session),
      // Only the last 4 digits of the number codes are texted to.
      textNumberEnd: user?.signin_mobile ? user.signin_mobile.slice(-4) : '',
      texting: Boolean(textCodes?.configured),
      // null when WorkOS could not be asked; the screen then says so instead of showing "none".
      authenticators: factors ? factors.filter((f) => f?.type === 'totp').map((f) => ({ id: f.id, since: String(f.created_at ?? '').slice(0, 10) })) : null,
    });
  }

  async function authenticatorStart(c) {
    guard(c);
    const session = await securitySession(c, { fresh: true });
    const made = await workos.enrollAuthenticator(session.subject, session.email);
    if (!made.challengeId || !made.qrCode) throw new HttpError(502, 'authenticator_failed', 'The sign-in service did not start the setup. Try again.');
    // The first code may only confirm the setup this browser started.
    setCookie(c, TOTP_COOKIE, made.challengeId, { path: '/auth/security', httpOnly: true, secure: isHttps(c.req.url), sameSite: 'Strict', maxAge: 10 * 60 });
    return c.json({ qrCode: made.qrCode, secret: made.secret });
  }

  async function authenticatorVerify(c) {
    guard(c);
    const session = await securitySession(c, { fresh: true });
    const challengeId = getCookie(c, TOTP_COOKIE);
    if (!challengeId) throw new HttpError(400, 'setup_expired', 'That setup has expired. Start again.');
    const body = await c.req.json().catch(() => ({}));
    const code = String(body?.code ?? '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'code_wrong', 'Enter the 6-digit code from the app.');
    let answer;
    try {
      answer = await workos.verifyChallenge(challengeId, code);
    } catch (err) {
      if (err?.status === 404 || err?.status === 422) throw new HttpError(400, 'code_wrong', 'That code is not right, or it has expired. Try the newest code.');
      throw err;
    }
    if (!answer.valid) throw new HttpError(400, 'code_wrong', 'That code is not right. Try the newest code in the app.');
    deleteCookie(c, TOTP_COOKIE, { path: '/auth/security', secure: isHttps(c.req.url) });
    // "Change": a new app replaces the old ones, so a lost phone stops working as a second step.
    const factors = await workos.listAuthFactors(session.subject);
    await Promise.all(factors.filter((f) => f?.type === 'totp' && f.id && f.id !== answer.factorId).map((f) => workos.deleteAuthFactor(f.id)));
    await auditOwn(session.subject, 'two_factor.authenticator_added', session.email);
    return c.json({ added: true });
  }

  async function authenticatorRemove(c) {
    guard(c);
    const session = await securitySession(c, { fresh: true });
    const id = c.req.param('id');
    const factors = (await workos.listAuthFactors(session.subject)).filter((f) => f?.type === 'totp');
    // Only one of this person's own apps.
    if (!factors.some((f) => f.id === id)) throw new HttpError(404, 'not_found');
    // Owners and office people must keep a second step: without an app they need a number codes can be texted to, or
    // e-mailed codes (always available when e-mail is set up, since everyone has a confirmed sign-in address).
    if (factors.length === 1 && !mailer?.configured && (await secondStepRequired(db, session.subject, session.email))) {
      const mobile = textCodes?.configured ? await mobileFor(session.subject, session.email, '') : null;
      if (!mobile) throw new HttpError(409, 'last_second_step', 'This is your only second step. Set up texted codes first, or add another app.');
    }
    await workos.deleteAuthFactor(id);
    await auditOwn(session.subject, 'two_factor.authenticator_removed', session.email);
    return c.json({ removed: true });
  }

  return {
    /** For createApp({ resolveSession }). Identity comes from our cookie and database only. */
    async resolveSession(req) {
      const cookies = Object.fromEntries(
        (req.headers.get('cookie') ?? '').split(';').map((part) => {
          const i = part.indexOf('=');
          return i < 0 ? [part.trim(), ''] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
        }),
      );
      const session = await findSession(db, cookies[sessionCookieName(req.url)]);
      return session ? { subject: session.subject, email: session.email, name: session.name, mfa: session.mfa, signedInSeconds: session.signedInSeconds } : null;
    },

    mount(app) {
      // "Forgot password?" on the welcome screen. The answer is the same whether or not the address has an account,
      // so it cannot be used to find out who has one; a failure at WorkOS is logged without the address.
      app.post('/auth/forgot', async (c) => {
        const body = await c.req.json().catch(() => ({}));
        const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email)) return c.json({ error: 'invalid_email', message: 'Enter your e-mail address.' }, 400);
        try {
          await workos.sendPasswordReset(email);
        } catch (err) {
          if (err?.status !== 404 && err?.status !== 422) console.error(`Password reset not sent: ${err?.status ?? 'error'}`);
        }
        c.header('Cache-Control', 'no-store');
        return c.body(null, 204);
      });
      app.get('/auth/login', start('sign-in'));
      app.get('/auth/signup', start('sign-up'));
      app.get('/auth/callback', callback);
      app.get('/auth/text', textPage);
      app.post('/auth/text', textCheck);
      app.post('/auth/text/resend', textResend);
      app.post('/auth/text/switch', textSwitch);
      app.post('/auth/logout', logout);
      app.post('/auth/logout-everywhere', logoutEverywhere);
      app.get('/auth/security', securityStatus);
      app.post('/auth/security/authenticator', authenticatorStart);
      app.post('/auth/security/authenticator/verify', authenticatorVerify);
      app.delete('/auth/security/authenticator/:id', authenticatorRemove);
    },
  };
}
