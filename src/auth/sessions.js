// src/auth/sessions.js
// Creates, looks up and ends sign-in sessions. Serves the sign-in routes
// (src/auth/routes.js) and the API's resolveSession hook (src/app.js).
// Reads/writes: sessions (db/migrations/0003_sessions.sql; e-mailed sign-in codes: 0078_email_codes.sql).
//
// The browser holds a random 256-bit value in an HttpOnly cookie; the database
// holds only its SHA-256. Every call here uses withSystem because a session is
// looked up before any company context exists, and the sessions table is not
// reachable from withTenant at all (no grant to groundup_app).

import { withSystem } from '../db/tenant.js';

// Business rule: a browser left unused for 8 hours must sign in again, and no
// session lasts longer than 7 days however active it is. Eight hours covers a
// working day on a job site without asking crew for their code again, while a
// phone lost overnight is signed out by morning.
export const IDLE_TIMEOUT_SECONDS = 8 * 60 * 60;
export const MAX_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

// "Remember me": the person ticked the box on the welcome
// screen, so this browser stays signed in for 30 days, used or not, and then
// must sign in with two-factor again. The trade-off is a lost, unlocked phone:
// an owner closes that door at once by deactivating the member (membership is
// checked on every request), and signing out ends the session.
export const REMEMBERED_SECONDS = 30 * 24 * 60 * 60;

// Writing last_seen_at on every request would turn each read into a write.
// One update a minute is precise enough for idle limits measured in hours.
const TOUCH_INTERVAL_SECONDS = 60;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Records a completed sign-in and returns the cookie value for the browser.
 * Callers must have run the two-factor check first; a session that did not
 * pass it is never stored.
 */
export async function createSession(db, { subject, email, name, authMethod, providerSessionId, remember = false }) {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const idleSeconds = remember ? REMEMBERED_SECONDS : IDLE_TIMEOUT_SECONDS;
  const maxAgeSeconds = remember ? REMEMBERED_SECONDS : MAX_LIFETIME_SECONDS;
  // withSystem: there is no company yet at sign-in (see file header).
  await withSystem(db, (tx) =>
    tx.query(
      `INSERT INTO sessions (token_hash, auth_subject, email, full_name, auth_method, two_factor, provider_session_id, expires_at, idle_timeout_seconds)
       VALUES ($1, $2, $3, $4, $5, true, $6, now() + make_interval(secs => $7), $8)`,
      [tokenHash, subject, email.trim().toLowerCase(), (name ?? '').trim(), authMethod, providerSessionId ?? '', maxAgeSeconds, idleSeconds],
    ),
  );
  return { token, maxAgeSeconds };
}

// A sign-in waiting for its text-message code (src/auth/text-codes.js) is a session row with two_factor = false
// that lasts 10 minutes. Its token lives in its own cookie, never the session cookie, and the API refuses any
// session without two-factor anyway (src/app.js), so a waiting row opens nothing. auth_method holds the first
// factor and the "remember me" choice until the code is confirmed ("Password:pending" or "Password:pending:remember").
const PENDING_SECONDS = 10 * 60;

/** Stores a sign-in that has passed its password and waits for a text-message code. Returns the waiting token. */
export async function createPendingSession(db, { subject, email, name, authMethod, providerSessionId, remember = false }) {
  const token = randomToken();
  await withSystem(db, async (tx) => tx.query(
    `INSERT INTO sessions (token_hash, auth_subject, email, full_name, auth_method, two_factor, provider_session_id, expires_at, idle_timeout_seconds)
     VALUES ($1, $2, $3, $4, $5, false, $6, now() + make_interval(secs => $7), $7)`,
    [await sha256Hex(token), subject, email.trim().toLowerCase(), (name ?? '').trim(), `${authMethod}:pending${remember ? ':remember' : ''}`, providerSessionId ?? '', PENDING_SECONDS],
  ));
  return token;
}

/** The person a waiting sign-in belongs to, or null when it is unknown, used, cancelled or older than 10 minutes. */
export async function findPendingSession(db, token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const tokenHash = await sha256Hex(token);
  return withSystem(db, async (tx) => (await tx.query(
    `SELECT auth_subject AS subject, email, full_name AS name, provider_session_id AS "providerSessionId" FROM sessions
      WHERE token_hash = $1 AND two_factor = false AND revoked_at IS NULL AND expires_at > now()`,
    [tokenHash],
  )).rows[0] ?? null);
}

/**
 * Turns a waiting sign-in into a full session once its code was right: a new token (the waiting one stops
 * working), two_factor on, and the usual lifetime. Returns the cookie value, or null if it was no longer waiting.
 */
export async function confirmPendingSession(db, token, channel = 'text') {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const fresh = randomToken();
  return withSystem(db, async (tx) => {
    const row = (await tx.query(
      `SELECT id, auth_method FROM sessions WHERE token_hash = $1 AND two_factor = false AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`,
      [await sha256Hex(token)],
    )).rows[0];
    if (!row) return null;
    const [first, , remembered] = row.auth_method.split(':');
    const remember = remembered === 'remember';
    const idleSeconds = remember ? REMEMBERED_SECONDS : IDLE_TIMEOUT_SECONDS;
    const maxAgeSeconds = remember ? REMEMBERED_SECONDS : MAX_LIFETIME_SECONDS;
    await tx.query(
      `UPDATE sessions SET token_hash = $2, two_factor = true, auth_method = $3, last_seen_at = now(),
              expires_at = now() + make_interval(secs => $4), idle_timeout_seconds = $5 WHERE id = $1`,
      [row.id, await sha256Hex(fresh), `${first}+${channel === 'email' ? 'Email' : 'Text'}`, maxAgeSeconds, idleSeconds],
    );
    return { token: fresh, maxAgeSeconds };
  });
}

/**
 * Returns the signed-in person for a cookie value, or null if the session is
 * unknown, ended, expired or idle for too long.
 * @returns {Promise<{ subject: string, email: string, name: string, mfa: boolean, providerSessionId: string } | null>}
 */
export async function findSession(db, token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const tokenHash = await sha256Hex(token);
  // withSystem: session lookup happens before a company context exists.
  return withSystem(db, async (tx) => {
    const row = (
      await tx.query(
        `SELECT id, auth_subject, email, full_name, two_factor, provider_session_id, auth_method,
                extract(epoch FROM now() - created_at) AS signed_in_seconds,
                extract(epoch FROM now() - last_seen_at) AS idle_seconds
           FROM sessions
          WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
            AND last_seen_at > now() - make_interval(secs => idle_timeout_seconds)`,
        [tokenHash],
      )
    ).rows[0];
    if (!row) return null;
    if (Number(row.idle_seconds) > TOUCH_INTERVAL_SECONDS) {
      await tx.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.id]);
    }
    return {
      subject: row.auth_subject,
      email: row.email,
      name: row.full_name,
      mfa: row.two_factor === true,
      providerSessionId: row.provider_session_id,
      authMethod: row.auth_method,
      // Seconds since the person typed their password (or used their passkey) for this session; the security
      // settings use it to ask for a fresh sign-in (recentSignIn below).
      signedInSeconds: Number(row.signed_in_seconds),
    };
  });
}

// Changing how someone signs in (their texted-code number, their authenticator app) needs a sign-in within the
// last 10 minutes, so a browser left signed in cannot be used to move the second step somewhere else.
export const RECENT_SIGN_IN_SECONDS = 10 * 60;
export const recentSignIn = (session) => Number.isFinite(session?.signedInSeconds) && session.signedInSeconds <= RECENT_SIGN_IN_SECONDS;

/**
 * "Sign out everywhere": ends every open session of the person who owns this cookie, on every device, including
 * this one. Returns the provider's session ids so those can be ended too.
 */
export async function revokeAllSessions(db, token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return [];
  const tokenHash = await sha256Hex(token);
  return withSystem(db, async (tx) => {
    const { rows } = await tx.query(
      `UPDATE sessions SET revoked_at = now()
        WHERE revoked_at IS NULL
          AND auth_subject = (SELECT auth_subject FROM sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now())
        RETURNING provider_session_id`,
      [tokenHash],
    );
    return rows.map((r) => r.provider_session_id).filter(Boolean);
  });
}

/** Ends a session. Returns the provider's session id so it can be ended too, or null. */
export async function revokeSession(db, token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const tokenHash = await sha256Hex(token);
  // withSystem: sign-out has no company context.
  return withSystem(db, async (tx) => {
    const { rows } = await tx.query(
      'UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING provider_session_id',
      [tokenHash],
    );
    return rows[0]?.provider_session_id || null;
  });
}

// E-mailed sign-in codes (0078). Wrong answers are counted on the row; after MAX_CODE_TRIES the code is spent.
const MAX_CODE_TRIES = 5;

/** A fresh 6-digit code, every value equally likely. */
export function newSignInCode() {
  const limit = 4294000000; // a multiple of 1,000,000 below 2^32, so the remainder carries no bias
  for (;;) {
    const [n] = crypto.getRandomValues(new Uint32Array(1));
    if (n < limit) return String(n % 1000000).padStart(6, '0');
  }
}

/**
 * Stores the code e-mailed for this waiting sign-in (its hash only); a resend replaces the code. Wrong answers are
 * not reset by a resend: they count for the whole waiting sign-in, so asking for new codes does not buy more guesses.
 */
export async function setPendingCode(db, token, code) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return false;
  return withSystem(db, async (tx) => (await tx.query(
    `UPDATE sessions SET code_hash = $2
      WHERE token_hash = $1 AND two_factor = false AND revoked_at IS NULL AND expires_at > now() RETURNING id`,
    [await sha256Hex(token), await sha256Hex(`${token}:${code}`)],
  )).rows.length === 1);
}

/** 'approved', 'wrong' or 'expired' (no code, too many wrong answers, or the waiting sign-in is over). */
export async function checkPendingCode(db, token, code) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token) || !/^\d{6}$/.test(String(code))) return 'wrong';
  const want = await sha256Hex(`${token}:${code}`);
  return withSystem(db, async (tx) => {
    const row = (await tx.query(
      `SELECT id, code_hash, code_tries FROM sessions
        WHERE token_hash = $1 AND two_factor = false AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`,
      [await sha256Hex(token)],
    )).rows[0];
    if (!row || !row.code_hash || row.code_tries >= MAX_CODE_TRIES) return 'expired';
    if (row.code_hash === want) {
      await tx.query("UPDATE sessions SET code_hash = '' WHERE id = $1", [row.id]);
      return 'approved';
    }
    await tx.query('UPDATE sessions SET code_tries = code_tries + 1 WHERE id = $1', [row.id]);
    return row.code_tries + 1 >= MAX_CODE_TRIES ? 'expired' : 'wrong';
  });
}
