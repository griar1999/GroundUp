// src/auth/workos.js
// The only file that talks to WorkOS, our login provider. Serves the sign-in
// routes in src/auth/routes.js. WorkOS holds passwords, passkeys and
// authenticator secrets; Metivo stores none of them.
//
// Uses plain fetch against the WorkOS REST API so the same code runs on
// Cloudflare Workers and in Node tests (tests inject a fake fetch).
//
// Security decisions:
//   * The API key is sent only to api.workos.com and never reaches the browser.
//   * Sign-in uses the authorization-code flow with PKCE: the browser only ever
//     carries a one-time code, which is useless without the verifier we keep in
//     an HttpOnly cookie and the API key we keep on the server.

const DEFAULT_BASE_URL = 'https://api.workos.com';

/** Raised when WorkOS refuses a request. `code` is WorkOS's error code if it sent one. */
export class WorkosError extends Error {
  constructor(status, code, message) {
    super(message || code || `WorkOS request failed (${status})`);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {{ apiKey: string, clientId: string, baseUrl?: string, fetch?: typeof fetch }} config
 */
export function createWorkos({ apiKey, clientId, baseUrl = DEFAULT_BASE_URL, fetch: fetchImpl = fetch }) {
  if (!apiKey || !clientId) throw new Error('WorkOS is not configured: WORKOS_API_KEY and WORKOS_CLIENT_ID are required.');

  async function request(method, path, body) {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON error page; handled by the status check below.
    }
    if (!res.ok) throw new WorkosError(res.status, data?.code ?? data?.error, data?.message ?? data?.error_description);
    return data;
  }

  return {
    /**
     * Where to send the browser to sign in or sign up on the WorkOS-hosted
     * page (AuthKit).
     * @param {{ redirectUri: string, state: string, codeChallenge: string, screenHint?: 'sign-in'|'sign-up' }} o
     */
    authorizeUrl({ redirectUri, state, codeChallenge, screenHint = 'sign-in' }) {
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        provider: 'authkit',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        screen_hint: screenHint,
      });
      return `${baseUrl}/user_management/authorize?${q}`;
    },

    /**
     * Swaps the one-time code from the callback for the signed-in person.
     * @returns {Promise<{ user: object, accessToken: string, authenticationMethod: string|null }>}
     */
    async exchangeCode({ code, codeVerifier, ipAddress, userAgent }) {
      const data = await request('POST', '/user_management/authenticate', {
        client_id: clientId,
        client_secret: apiKey,
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        ...(ipAddress ? { ip_address: ipAddress } : {}),
        ...(userAgent ? { user_agent: userAgent } : {}),
      });
      return {
        user: data.user,
        accessToken: data.access_token,
        authenticationMethod: data.authentication_method ?? null,
        impersonated: Boolean(data.impersonator),
      };
    },

    /** The second factors (authenticator apps) a person has set up with WorkOS. */
    async listAuthFactors(userId) {
      const data = await request('GET', `/user_management/users/${encodeURIComponent(userId)}/auth_factors`);
      return data?.data ?? [];
    },

    /**
     * "Forgot password": WorkOS e-mails the person a link to set a new password on its hosted page. WorkOS limits this
     * to 3 requests a minute per address. The token it returns is not used or kept here.
     */
    async sendPasswordReset(email) {
      await request('POST', '/user_management/password_reset', { email });
    },

    /**
     * Starts setting up an authenticator app. Returns the QR code (a data: image), the secret for typing in by hand,
     * and the challenge the first code is checked against. WorkOS does not list the app as a second factor until
     * that first code is right, so an abandoned setup changes nothing.
     */
    async enrollAuthenticator(userId, email) {
      const data = await request('POST', `/user_management/users/${encodeURIComponent(userId)}/auth_factors`, { type: 'totp', totp_issuer: 'Tectura', totp_user: email });
      return {
        factorId: data?.authentication_factor?.id ?? '',
        qrCode: data?.authentication_factor?.totp?.qr_code ?? '',
        secret: data?.authentication_factor?.totp?.secret ?? '',
        challengeId: data?.authentication_challenge?.id ?? '',
      };
    },

    /** Checks a code from the authenticator app. Returns { valid, factorId }. */
    async verifyChallenge(challengeId, code) {
      const data = await request('POST', `/auth/challenges/${encodeURIComponent(challengeId)}/verify`, { code });
      return { valid: data?.valid === true, factorId: data?.challenge?.authentication_factor_id ?? '' };
    },

    /** Removes a second factor. */
    async deleteAuthFactor(factorId) {
      await request('DELETE', `/auth/factors/${encodeURIComponent(factorId)}`);
    },

    /** Ends the WorkOS-side session without involving the browser. */
    async revokeSession(sessionId) {
      await request('POST', '/user_management/sessions/revoke', { session_id: sessionId });
    },

    /** Browser redirect that ends the WorkOS-hosted session, then returns to us. */
    logoutUrl({ sessionId, returnTo }) {
      const q = new URLSearchParams({ session_id: sessionId, ...(returnTo ? { return_to: returnTo } : {}) });
      return `${baseUrl}/user_management/sessions/logout?${q}`;
    },
  };
}
