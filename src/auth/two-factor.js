// src/auth/two-factor.js
// Decides whether a completed WorkOS sign-in satisfied Metivo's rule that
// every user, crew included, signs in with two factors. Called once per
// sign-in by src/auth/routes.js; the answer is stored on the session row.
//
// Why this exists: WorkOS does not put a "passed two-factor" marker in what it
// returns to us, so we work it out from two facts it does give us: how the
// person signed in, and which second factors they have set up.
//
// The rule, deliberately fail-closed (anything not listed is refused):
//   * Passkey: accepted on its own. A passkey is something you have (the
//     device) unlocked by something you are or know (fingerprint, face, PIN),
//     and cannot be phished. The build plan makes passkeys the default.
//   * Password or emailed code: accepted only if the person has an
//     authenticator app set up with WorkOS. WorkOS challenges an enrolled
//     person for their code before it completes the sign-in. The app is optional
//     (owner, 2026-12-22): "Require MFA" is off in the WorkOS dashboard, and people
//     without an app get a texted or e-mailed code instead (below). WorkOS
//     lists a factor only after the person has proved it with a first code
//     (checked against the live API on 2026-12-04: a factor that was started
//     but never confirmed is not listed), so a half-finished setup does not
//     count.
//   * Password with no authenticator app: refused here, but src/auth/routes.js may then finish the sign-in
//     with a code texted to the mobile number on the person's Team profile (Twilio Verify) or e-mailed to their
//     confirmed sign-in address (0078). Only a session whose code was confirmed is ever given two_factor = true.
//   * Everything else (Google and other social sign-in, company SSO, support
//     impersonation, migrated sessions): refused until someone has confirmed
//     how WorkOS applies two-factor to that method and added it here on
//     purpose. Do not add an opt-out.

const FIRST_FACTOR_METHODS = new Set(['Password', 'MagicAuth']);

/**
 * @param {{ method: string|null, impersonated: boolean, factors: Array<{ type?: string }> }} signIn
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkTwoFactor({ method, impersonated, factors }) {
  if (impersonated || method === 'Impersonation') return { ok: false, reason: 'impersonation_not_allowed' };
  if (method === 'Passkey') return { ok: true };
  if (FIRST_FACTOR_METHODS.has(method)) {
    const hasAuthenticator = Array.isArray(factors) && factors.some((f) => f?.type === 'totp');
    return hasAuthenticator ? { ok: true } : { ok: false, reason: 'no_second_factor' };
  }
  return { ok: false, reason: 'sign_in_method_not_allowed' };
}
