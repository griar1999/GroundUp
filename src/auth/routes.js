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
//   GET  /auth/callback   WorkOS sends the browser back here with a one-time code
//   POST /auth/logout     end our session and the WorkOS session (JSON
//                         { redirect } when the caller asks for JSON)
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
import { createSession, findSession, revokeSession, randomToken, sha256Hex } from './sessions.js';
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

const PAGE_HEAD = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Metivo sign-in</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5">';
const PAGE_FOOT = '<p><a href="/auth/login">Try signing in again</a></p></body></html>';

// Fixed text only. Nothing from the request or from WorkOS is placed in these
// pages, so they cannot be used to inject markup.
const FAILURE_PAGES = {
  no_second_factor: ['Two-factor sign-in is required', 'Your account does not have an authenticator app set up yet. Sign in again and follow the steps to add one, or use a passkey.'],
  sign_in_method_not_allowed: ['That sign-in method is not available', 'Please sign in with a passkey, or with your email and password plus your authenticator app code.'],
  impersonation_not_allowed: ['Sign-in not allowed', 'This kind of sign-in is not permitted in Metivo.'],
  email_not_verified: ['Confirm your email first', 'Your email address has not been confirmed yet. Check your inbox for the confirmation message, then sign in again.'],
  sign_in_failed: ['Sign-in did not complete', 'Something interrupted the sign-in. No account details were changed.'],
};

/**
 * @param {{ db: object, workos: object }} deps workos is createWorkos() from ./workos.js
 * @returns {{ resolveSession: (req: Request) => Promise<object|null>, mount: (app: object) => void }}
 */
export function createAuth({ db, workos }) {
  const fail = (c, reason, status = 403) => {
    const [title, text] = FAILURE_PAGES[reason] ?? FAILURE_PAGES.sign_in_failed;
    c.header('Cache-Control', 'no-store');
    return c.html(`${PAGE_HEAD}<h1 style="font-size:1.25rem">${title}</h1><p>${text}</p>${PAGE_FOOT}`, status);
  };

  const start = (screenHint) => async (c) => {
    const state = randomToken();
    const verifier = randomToken();
    // "Remember me" travels in our own HttpOnly cookie,
    // not through WorkOS, so nothing on the way back can switch it on. It only
    // lengthens the session; two-factor is still required to get one.
    const remember = c.req.query('remember') === '1' ? '1' : '0';
    setCookie(c, loginCookieName(c.req.url), `${state}.${verifier}.${remember}`, cookieOptions(c.req.url, LOGIN_COOKIE_SECONDS));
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
    const [expectedState, verifier, remember] = (getCookie(c, loginCookieName(c.req.url)) ?? '').split('.');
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
    const refuse = async (reason) => {
      if (sid) await workos.revokeSession(sid).catch(() => {});
      return fail(c, reason);
    };

    const user = signIn.user;
    if (!user?.id || !user?.email) return refuse('sign_in_failed');
    // Invitations are matched on email (src/services/members.js), so an
    // unconfirmed address must never count as proof of who someone is.
    if (user.email_verified !== true) return refuse('email_not_verified');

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
    if (!twoFactor.ok) return refuse(twoFactor.reason);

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
      return session ? { subject: session.subject, email: session.email, name: session.name, mfa: session.mfa } : null;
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
      app.post('/auth/logout', logout);
    },
  };
}
