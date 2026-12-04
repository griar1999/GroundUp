// src/auth/sessions.js
// Creates, looks up and ends sign-in sessions. Serves the sign-in routes
// (src/auth/routes.js) and the API's resolveSession hook (src/app.js).
// Reads/writes: sessions (db/migrations/0003_sessions.sql).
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

// "Keep me signed in on this device": the person ticked the box on the welcome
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
        `SELECT id, auth_subject, email, full_name, two_factor, provider_session_id,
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
    };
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
