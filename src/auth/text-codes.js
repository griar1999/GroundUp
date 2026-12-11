// src/auth/text-codes.js
// Sign-in codes by text message, sent and checked by Twilio Verify. Serves the sign-in routes
// (src/auth/routes.js): someone who signed in with a password and has neither an authenticator app nor a
// passkey gets a 6-digit code at the mobile number on their Team profile, and types it on /auth/text.
//
// Twilio creates the code, texts it from its own numbers (no Tectura phone number is needed), lets it
// expire after 10 minutes and allows a handful of tries per code; Tectura never sees or stores the code.
// Configured with TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_VERIFY_SID (the Verify service, "VA…").
// Uses plain fetch so it runs on Cloudflare Workers and in tests (tests pass a fake).
//
// Security decisions:
//   * The account token goes only to verify.twilio.com, never to the browser or the logs.
//   * Logs say only that a send or check failed and Twilio's error code, never the number or the code.

/**
 * @returns {{ configured: boolean, start(to: string): Promise<boolean>, check(to: string, code: string): Promise<'approved'|'wrong'|'expired'>, lastError: () => number|null }}
 */
export function createTextCodes(env = {}, fetchFn = fetch) {
  const sid = env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN;
  const service = env.TWILIO_VERIFY_SID;
  const configured = Boolean(sid && token && service);
  const call = (path, form) => fetchFn(`https://verify.twilio.com/v2/Services/${encodeURIComponent(service)}/${path}`, {
    method: 'POST',
    headers: { authorization: `Basic ${btoa(`${sid}:${token}`)}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  // Twilio's error number for the last send that failed (21608: the account may only text verified numbers), shown
  // on the error page as a reference (as Tobi does) so a failure explains itself. Never the number or the code.
  let lastError = null;
  return {
    configured,
    lastError: () => lastError,
    /** Texts a new code to `to` (+15551234567). False when Twilio would not send it. */
    async start(to) {
      lastError = null;
      if (!configured) return false;
      try {
        const res = await call('Verifications', { To: to, Channel: 'sms' });
        if (res.ok) return true;
        const answer = await res.json().catch(() => ({}));
        lastError = Number.isInteger(answer.code) ? answer.code : res.status;
        console.error(`Sign-in code not sent: ${answer.code ?? res.status}`);
        return false;
      } catch (err) {
        console.error(`Sign-in code not sent: ${err?.name ?? 'error'}`);
        return false;
      }
    },
    /**
     * Checks a typed code. 'expired' when the code can no longer be used (too old, too many tries, or none was
     * sent), so the person must sign in again; 'wrong' when they may try again.
     */
    async check(to, code) {
      if (!configured || !/^\d{4,10}$/.test(code)) return 'wrong';
      try {
        const res = await call('VerificationCheck', { To: to, Code: code });
        const answer = await res.json().catch(() => ({}));
        if (res.ok) return answer.status === 'approved' ? 'approved' : 'wrong';
        // 404: no pending code (expired or already used); 60202: too many tries.
        if (res.status === 404 || res.status === 429 || answer.code === 60202 || answer.code === 20404) return 'expired';
        console.error(`Sign-in code not checked: ${answer.code ?? res.status}`);
        return 'wrong';
      } catch (err) {
        console.error(`Sign-in code not checked: ${err?.name ?? 'error'}`);
        return 'wrong';
      }
    },
  };
}
