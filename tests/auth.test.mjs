// tests/auth.test.mjs
// Sign-in through the login provider: the redirect, the callback checks
// (state, confirmed email, two-factor), session cookies, idle and absolute
// expiry, sign-out, and that sessions are unreachable from company requests.
// WorkOS is replaced by a fake fetch so no network is used. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/auth/routes.js';
import { createWorkos } from '../src/auth/workos.js';
import { checkTwoFactor } from '../src/auth/two-factor.js';
import { poolDb } from '../src/db/postgres.js';
import { withTenant, withSystem } from '../src/db/tenant.js';

const ORIGIN = 'https://app.test';
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const fakeJwt = (claims) => `${b64url({ alg: 'RS256' })}.${b64url(claims)}.sig`;

/**
 * A stand-in for api.workos.com. `people` maps a one-time code to what WorkOS
 * would return for that sign-in.
 */
function fakeWorkos(people) {
  const calls = [];
  // Each person's listed second factors, made from `factors` the first time they are asked for.
  const factorLists = new Map();
  const pendingFactors = new Map();
  let seq = 0;
  const listed = (userId) => {
    if (!factorLists.has(userId)) {
      const p = Object.values(people).find((x) => x.id === userId);
      factorLists.set(userId, (p?.factors ?? []).map((type, i) => ({ object: 'authentication_factor', id: `f_${userId}_${i}`, type, created_at: '2026-12-01T00:00:00Z' })));
    }
    return factorLists.get(userId);
  };
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, pathname, body, authorization: init.headers?.authorization });
    const json = (status, data) => new Response(JSON.stringify(data), { status });
    if (pathname === '/user_management/authenticate') {
      const p = people[body.code];
      if (!p) return json(400, { error: 'invalid_grant', error_description: 'bad code' });
      return json(200, {
        user: { id: p.id, email: p.email, email_verified: p.emailVerified ?? true, first_name: p.first ?? 'Pat', last_name: 'Lee' },
        access_token: fakeJwt({ sub: p.id, sid: `session_${p.id}` }),
        refresh_token: 'never-stored',
        authentication_method: p.method,
        ...(p.impersonator ? { impersonator: { email: 'support@example.com' } } : {}),
      });
    }
    const factors = pathname.match(/^\/user_management\/users\/([^/]+)\/auth_factors$/);
    if (factors && init.method === 'POST') {
      // Setup started: the factor is only listed once its first code (always 123456 here) is confirmed.
      const id = `f_new_${++seq}`;
      pendingFactors.set(`ch_${seq}`, { id, user: factors[1] });
      return json(201, { authentication_factor: { id, type: 'totp', totp: { qr_code: 'data:image/png;base64,AAAA', secret: 'SECRETKEY' } }, authentication_challenge: { id: `ch_${seq}` } });
    }
    if (factors) return json(200, { object: 'list', data: listed(factors[1]) });
    const verify = pathname.match(/^\/auth\/challenges\/([^/]+)\/verify$/);
    if (verify) {
      const p = pendingFactors.get(verify[1]);
      if (!p) return json(404, { message: 'not found' });
      if (body.code !== '123456') return json(200, { valid: false, challenge: { id: verify[1], authentication_factor_id: p.id } });
      listed(p.user).push({ object: 'authentication_factor', id: p.id, type: 'totp', created_at: '2026-12-14T00:00:00Z' });
      return json(200, { valid: true, challenge: { id: verify[1], authentication_factor_id: p.id } });
    }
    const gone = pathname.match(/^\/auth\/factors\/([^/]+)$/);
    if (gone && init.method === 'DELETE') {
      for (const list of factorLists.values()) { const i = list.findIndex((x) => x.id === gone[1]); if (i >= 0) list.splice(i, 1); }
      return new Response(null, { status: 204 });
    }
    if (pathname === '/user_management/sessions/revoke') return json(200, {});
    if (pathname === '/user_management/password_reset') return Object.values(PEOPLE).some((p) => p.email.toLowerCase() === body?.email) ? json(201, { object: 'password_reset' }) : json(404, { message: 'User not found' });
    return json(404, { message: 'not found' });
  };
  return { fetch, calls, listed };
}

const PEOPLE = {
  'code-totp': { id: 'user_totp', email: 'Owner@Example.com', method: 'Password', factors: ['totp'] },
  'code-passkey': { id: 'user_passkey', email: 'crew@example.com', method: 'Passkey', factors: [] },
  'code-nofactor': { id: 'user_nofactor', email: 'nofactor@example.com', method: 'Password', factors: [] },
  'code-google': { id: 'user_google', email: 'g@example.com', method: 'GoogleOAuth', factors: ['totp'] },
  'code-unverified': { id: 'user_unverified', email: 'u@example.com', method: 'Password', factors: ['totp'], emailVerified: false },
  'code-impersonated': { id: 'user_imp', email: 'i@example.com', method: 'Impersonation', factors: ['totp'], impersonator: true },
};

async function setup() {
  const db = await freshDb();
  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const auth = createAuth({ db, workos });
  const app = createApp({ db, resolveSession: auth.resolveSession, auth });

  // A tiny browser: keeps cookies between requests the way a real one would.
  const jar = new Map();
  const browser = async (method, path, { body, headers = {} } = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      const [name, value] = [pair.slice(0, i), pair.slice(i + 1)];
      if (value === '' || /max-age=0/i.test(line)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  const signIn = async (code) => {
    const start = await browser('GET', '/auth/login');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    return browser('GET', `/auth/callback?code=${code}&state=${state}`);
  };
  return { db, app, provider, browser, jar, signIn };
}

test('login redirects to WorkOS with PKCE and never exposes the API key', async () => {
  const { browser, jar } = await setup();
  const res = await browser('GET', '/auth/login');
  assert.equal(res.status, 302);
  const url = new URL(res.headers.get('location'));
  assert.equal(url.origin + url.pathname, 'https://api.workos.com/user_management/authorize');
  assert.equal(url.searchParams.get('client_id'), 'client_123');
  assert.equal(url.searchParams.get('provider'), 'authkit');
  assert.equal(url.searchParams.get('redirect_uri'), `${ORIGIN}/auth/callback`);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge').length >= 43);
  assert.ok(!res.headers.get('location').includes('sk_test_key'));
  assert.ok(jar.has('__Host-gu_login'));
  const signup = await browser('GET', '/auth/signup');
  assert.equal(new URL(signup.headers.get('location')).searchParams.get('screen_hint'), 'sign-up');
});

test('password plus authenticator app signs in and reaches the API', async () => {
  const { signIn, browser, jar, provider, db } = await setup();
  const res = await signIn('code-totp');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('__Host-gu_session='));
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.ok(!jar.has('__Host-gu_login'), 'one-time login cookie is cleared');

  const exchange = provider.calls.find((c) => c.pathname === '/user_management/authenticate');
  assert.equal(exchange.body.grant_type, 'authorization_code');
  assert.ok(exchange.body.code_verifier);

  const me = await browser('GET', '/api/me');
  assert.equal(me.status, 200);
  // Before a company exists the screens still need to say who is signed in.
  assert.deepEqual(await me.json(), { signedInAs: { email: 'owner@example.com', name: 'Pat Lee' }, user: null, admin: false, canCreateCompany: true, memberships: [], current: null, phoneConfirmed: false, phoneOnProfile: '', phoneAsk: false });
  const signup = await browser('POST', '/api/signup', { body: { companyName: 'Alpha Builders' } });
  assert.equal(signup.status, 201);
  const after = await (await browser('GET', '/api/me')).json();
  assert.equal(after.user.email, 'owner@example.com');
  assert.equal(after.current.role, 'owner');

  // Only a hash of the cookie is stored, and no provider token at all.
  const row = (await db.query('SELECT * FROM sessions')).rows[0];
  assert.notEqual(row.token_hash, jar.get('__Host-gu_session'));
  assert.ok(!JSON.stringify(row).includes('never-stored'));
  assert.equal(row.two_factor, true);
});

test('a passkey sign-in is accepted without an authenticator app', async () => {
  const { signIn, browser } = await setup();
  assert.equal((await signIn('code-passkey')).status, 302);
  assert.equal((await browser('GET', '/api/me')).status, 200);
});

test('sign-ins that do not satisfy two-factor get no session', async () => {
  for (const code of ['code-nofactor', 'code-google', 'code-impersonated', 'code-unverified']) {
    const { signIn, browser, jar, provider, db } = await setup();
    const res = await signIn(code);
    assert.equal(res.status, 403, code);
    assert.ok(!jar.has('__Host-gu_session'), code);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0, code);
    assert.equal((await browser('GET', '/api/me')).status, 401, code);
    // The provider session is ended so the next attempt starts clean.
    assert.ok(provider.calls.some((c) => c.pathname === '/user_management/sessions/revoke'), code);
  }
});

test('two-factor rule refuses anything it does not recognise', () => {
  assert.deepEqual(checkTwoFactor({ method: 'Passkey', impersonated: false, factors: [] }), { ok: true });
  assert.deepEqual(checkTwoFactor({ method: 'MagicAuth', impersonated: false, factors: [{ type: 'totp' }] }), { ok: true });
  assert.equal(checkTwoFactor({ method: 'Password', impersonated: false, factors: [{ type: 'sms' }] }).ok, false);
  assert.equal(checkTwoFactor({ method: 'Passkey', impersonated: true, factors: [] }).ok, false);
  for (const method of ['SSO', 'GoogleOAuth', 'MigratedSession', 'SomethingNew', null, undefined]) {
    assert.equal(checkTwoFactor({ method, impersonated: false, factors: [{ type: 'totp' }] }).ok, false, String(method));
  }
});

test('callback rejects a missing or mismatched state and a bad code', async () => {
  const { browser, db } = await setup();
  // No sign-in was started in this browser.
  assert.equal((await browser('GET', '/auth/callback?code=code-totp&state=anything')).status, 400);
  await browser('GET', '/auth/login');
  assert.equal((await browser('GET', '/auth/callback?code=code-totp&state=wrong')).status, 400);
  const start = await browser('GET', '/auth/login');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  assert.equal((await browser('GET', `/auth/callback?code=bogus&state=${state}`)).status, 400);
  // The state cookie is single-use: replaying the same callback fails.
  assert.equal((await browser('GET', `/auth/callback?code=code-totp&state=${state}`)).status, 400);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0);
});

test('sessions end when idle too long, past their hard limit, or forged', async () => {
  const { signIn, browser, jar, db } = await setup();
  await signIn('code-totp');
  assert.equal((await browser('GET', '/api/me')).status, 200);

  await db.query("UPDATE sessions SET last_seen_at = now() - interval '9 hours'");
  assert.equal((await browser('GET', '/api/me')).status, 401, 'idle for longer than 8 hours');

  await db.query("UPDATE sessions SET last_seen_at = now() - interval '2 hours'");
  assert.equal((await browser('GET', '/api/me')).status, 200);
  const seen = (await db.query("SELECT last_seen_at > now() - interval '1 minute' AS fresh FROM sessions")).rows[0];
  assert.equal(seen.fresh, true, 'activity resets the idle clock');

  await db.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
  assert.equal((await browser('GET', '/api/me')).status, 401, 'past the 7-day limit');

  jar.set('__Host-gu_session', 'A'.repeat(43));
  assert.equal((await browser('GET', '/api/me')).status, 401);
  // The plain-http cookie name is ignored on https, so it cannot be planted by a subdomain.
  jar.clear();
  jar.set('gu_session', 'A'.repeat(43));
  assert.equal((await browser('GET', '/api/me')).status, 401);
});

test('keep me signed in lasts 30 days on that browser only when asked for', async () => {
  const { browser, db } = await setup();
  const start = await browser('GET', '/auth/login?remember=1');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const res = await browser('GET', `/auth/callback?code=code-totp&state=${state}`);
  assert.equal(res.status, 302);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('__Host-gu_session='));
  assert.match(cookie, /Max-Age=2592000/i, 'cookie lasts 30 days');

  await db.query("UPDATE sessions SET last_seen_at = now() - interval '20 days'");
  assert.equal((await browser('GET', '/api/me')).status, 200, 'still signed in after 20 unused days');
  await db.query("UPDATE sessions SET last_seen_at = now() - interval '2 hours', expires_at = now() - interval '1 second'");
  assert.equal((await browser('GET', '/api/me')).status, 401, 'two-factor sign-in is required again after 30 days');

  // Only our own exact flag turns it on; anything else is an ordinary session.
  const plain = await setup();
  const s2 = await plain.browser('GET', '/auth/login?remember=yes');
  const state2 = new URL(s2.headers.get('location')).searchParams.get('state');
  const r2 = await plain.browser('GET', `/auth/callback?code=code-totp&state=${state2}`);
  assert.match(r2.headers.getSetCookie().find((c) => c.startsWith('__Host-gu_session=')), /Max-Age=604800/i);
  assert.equal((await plain.db.query('SELECT idle_timeout_seconds AS s FROM sessions')).rows[0].s, 28800);
});

test('sign-out ends our session and sends the browser to end the WorkOS one', async () => {
  const { signIn, browser, jar } = await setup();
  await signIn('code-totp');
  const stolen = jar.get('__Host-gu_session');

  const blocked = await browser('POST', '/auth/logout', { headers: { origin: 'https://evil.test' } });
  assert.equal(blocked.status, 403);
  assert.equal((await browser('GET', '/api/me')).status, 200, 'cross-site sign-out is ignored');

  // The screens ask for JSON; a plain form post gets a redirect instead.
  const res = await browser('POST', '/auth/logout', { headers: { origin: ORIGIN, accept: 'application/json' } });
  assert.equal(res.status, 200);
  const url = new URL((await res.json()).redirect);
  assert.equal(url.pathname, '/user_management/sessions/logout');
  assert.equal(url.searchParams.get('session_id'), 'session_user_totp');
  assert.equal(url.searchParams.get('return_to'), `${ORIGIN}/`);
  assert.ok(!jar.has('__Host-gu_session'));

  const plain = await browser('POST', '/auth/logout', { headers: { origin: ORIGIN } });
  assert.equal(plain.status, 303);
  assert.equal(plain.headers.get('location'), `${ORIGIN}/`, 'nothing left to end at the provider');

  // A copy of the cookie taken before sign-out no longer works.
  jar.set('__Host-gu_session', stolen);
  assert.equal((await browser('GET', '/api/me')).status, 401);
});

test('company requests cannot read or write sessions', async () => {
  const { signIn, browser, db } = await setup();
  await signIn('code-totp');
  await browser('POST', '/api/signup', { body: { companyName: 'Alpha Builders' } });
  const me = await (await browser('GET', '/api/me')).json();
  const ctx = { companyId: me.current.companyId, userId: me.user.id, role: 'owner', permissions: me.current.permissions };
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query('SELECT * FROM sessions')), /permission denied/);
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query('UPDATE sessions SET revoked_at = NULL')), /permission denied/);
});

test('poolDb commits, rolls back and always releases the connection', async () => {
  const log = [];
  const makePool = ({ failRollback = false } = {}) => ({
    query: async (sql) => (log.push(`pool:${sql}`), { rows: [] }),
    connect: async () => ({
      query: async (sql) => {
        log.push(sql);
        if (sql === 'ROLLBACK' && failRollback) throw new Error('connection lost');
        return { rows: [] };
      },
      release: (destroy) => log.push(`release:${destroy === true ? 'destroy' : 'reuse'}`),
    }),
  });

  await poolDb(makePool()).transaction((tx) => tx.query('SELECT 1'));
  assert.deepEqual(log.splice(0), ['BEGIN', 'SELECT 1', 'COMMIT', 'release:reuse']);

  await assert.rejects(poolDb(makePool()).transaction(async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(log.splice(0), ['BEGIN', 'ROLLBACK', 'release:reuse']);

  // If the rollback itself fails, the connection may still hold a company's
  // role and settings, so it must be destroyed, not reused.
  await assert.rejects(poolDb(makePool({ failRollback: true })).transaction(async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(log.splice(0), ['BEGIN', 'ROLLBACK', 'release:destroy']);
});

test('forgot password asks WorkOS to e-mail a reset link, and answers the same whether or not the address has an account', async () => {
  const { browser, provider } = await setup();
  const known = await browser('POST', '/auth/forgot', { body: { email: ' Owner@Example.com ' } });
  const unknown = await browser('POST', '/auth/forgot', { body: { email: 'nobody@example.com' } });
  assert.deepEqual([known.status, unknown.status], [204, 204], 'no hint which addresses have accounts');
  const sent = provider.calls.filter((c) => c.pathname === '/user_management/password_reset');
  assert.deepEqual(sent.map((c) => c.body.email), ['owner@example.com', 'nobody@example.com']);
  assert.equal((await browser('POST', '/auth/forgot', { body: { email: 'not an address' } })).status, 400);
});

test('with sign-up closed, a signed-in person without an invitation cannot make a company', async () => {
  const db = await freshDb();
  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const auth = createAuth({ db, workos });
  const closed = createApp({ db, resolveSession: async () => ({ subject: 'user_x', email: 'x@example.com', name: 'X', mfa: true }), auth, openSignup: false });
  const res = await closed.request(`${ORIGIN}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ companyName: 'Stranger Co' }) });
  assert.equal(res.status, 403);
  const me = await (await closed.request(`${ORIGIN}/api/me`)).json();
  assert.equal(me.canCreateCompany, false);
});

test('a password with no authenticator app finishes with a code texted to the mobile on the Team profile', async () => {
  const db = await freshDb();
  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const sent = [];
  const textCodes = { configured: true, start: async (to) => { sent.push(to); return true; }, check: async (to, code) => (code === '123456' ? 'approved' : code === '000000' ? 'expired' : 'wrong') };
  const auth = createAuth({ db, workos, textCodes, mobileFor: async (subject) => (subject === 'user_nofactor' ? '+16195550142' : null) });
  const app = createApp({ db, resolveSession: auth.resolveSession, auth });
  const jar = new Map();
  const go = async (method, path, { form, headers = {} } = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await app.request(`${ORIGIN}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers }, body: form ? new URLSearchParams(form).toString() : undefined });
    for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); const v = pair.slice(i + 1); if (v === '' || /max-age=0/i.test(line)) jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), v); }
    return res;
  };
  const start = await go('GET', '/auth/login');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const back = await go('GET', `/auth/callback?code=code-nofactor&state=${state}`);
  assert.equal(back.headers.get('location'), '/auth/text', 'sent to the code page');
  assert.deepEqual(sent, ['+16195550142']);
  assert.equal((await go('GET', '/api/me')).status, 401, 'no session while waiting');
  const page = await (await go('GET', '/auth/text')).text();
  assert.ok(page.includes('ending in 42') && !page.includes('6195550142'), 'only the last two digits are shown');
  assert.equal((await go('POST', '/auth/text', { form: { code: '111111' } })).status, 400, 'a wrong code is refused');
  assert.equal((await go('POST', '/auth/text', { form: { code: '123456' }, headers: { origin: 'https://evil.example' } })).status, 403, 'other sites cannot post it');
  const done = await go('POST', '/auth/text', { form: { code: '123456' } });
  assert.equal(done.status, 303);
  assert.equal((await go('GET', '/api/me')).status, 200, 'signed in after the right code');
  assert.equal((await go('POST', '/auth/text', { form: { code: '123456' } })).headers.get('location'), '/auth/login', 'the waiting sign-in is used up');
});

test('without a mobile on the profile, a password with no authenticator app is still refused', async () => {
  const db = await freshDb();
  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const textCodes = { configured: true, start: async () => true, check: async () => 'approved' };
  const auth = createAuth({ db, workos, textCodes, mobileFor: async () => null });
  const app = createApp({ db, resolveSession: auth.resolveSession, auth });
  const start = await app.request(`${ORIGIN}/auth/login`);
  const cookie = start.headers.getSetCookie().map((l) => l.split(';')[0]).join('; ');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const back = await app.request(`${ORIGIN}/auth/callback?code=code-nofactor&state=${state}`, { headers: { cookie } });
  assert.equal(back.status, 403);
});

test('no mobile on the profile: the code is e-mailed instead; wrong answers run out; texts can switch to e-mail', async () => {
  const db = await freshDb();
  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const mails = [];
  const mailer = { configured: true, send: async (m) => { mails.push(m); return true; } };
  const codeOf = () => mails.at(-1).text.match(/code is (\d{6})/)[1];
  let mobile = null;
  const textCodes = { configured: true, start: async () => true, check: async (to, code) => (code === '123456' ? 'approved' : 'wrong') };
  const auth = createAuth({ db, workos, textCodes, mailer, mobileFor: async () => mobile });
  const app = createApp({ db, resolveSession: auth.resolveSession, auth });
  let jar = new Map();
  const go = async (method, path, { form } = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await app.request(`${ORIGIN}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, body: form ? new URLSearchParams(form).toString() : undefined });
    for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); const v = pair.slice(i + 1); if (v === '' || /max-age=0/i.test(line)) jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), v); }
    return res;
  };
  const signIn = async () => {
    jar = new Map();
    const start = await go('GET', '/auth/login');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    return go('GET', `/auth/callback?code=code-nofactor&state=${state}`);
  };

  const first = await signIn();
  assert.equal(first.headers.get('location'), '/auth/text');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'nofactor@example.com');
  const page = await (await go('GET', '/auth/text')).text();
  assert.ok(page.includes('e-mailed a 6-digit code to n•••@example.com'), 'masked address shown');
  assert.ok(!page.includes('Text me a code instead'), 'no mobile, no switch to text');
  const wrong = codeOf() === '000000' ? '111111' : '000000';
  assert.equal((await go('POST', '/auth/text', { form: { code: wrong } })).status, 400);
  assert.equal((await go('POST', '/auth/text', { form: { code: codeOf() } })).status, 303);
  const me = await go('GET', '/api/me');
  assert.equal(me.status, 200, 'signed in with the e-mailed code');

  // Five wrong answers spend the waiting sign-in, resends included.
  await signIn();
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await go('POST', '/auth/text', { form: { code: codeOf() === '000000' ? '111111' : '000000' } })).status, 400);
    if (i === 1) await go('POST', '/auth/text/resend');
  }
  const fifth = await go('POST', '/auth/text', { form: { code: codeOf() === '000000' ? '111111' : '000000' } });
  assert.equal(fifth.status, 403, 'out of tries');
  assert.equal((await go('POST', '/auth/text', { form: { code: codeOf() } })).headers.get('location'), '/auth/login', 'nothing left to answer');

  // With a mobile the code is texted, and the person can ask for e-mail instead.
  mobile = '+16195550142';
  const before = mails.length;
  await signIn();
  assert.equal(mails.length, before, 'texted, not e-mailed');
  assert.ok((await (await go('GET', '/auth/text')).text()).includes('E-mail me a code instead'));
  const switched = await (await go('POST', '/auth/text/switch')).text();
  assert.equal(mails.length, before + 1);
  assert.ok(switched.includes('e-mailed') && switched.includes('Text me a code instead'));
  assert.equal((await go('POST', '/auth/text', { form: { code: codeOf() } })).status, 303);
  assert.equal((await go('GET', '/api/me')).status, 200);
});

test('the code goes to the mobile number on the Team profile of the oldest membership', async () => {
  const { signInMobile: profileMobile } = await import('../src/auth/routes.js');
  const db = await freshDb();
  const alice = person('alice');
  const { call } = testApp(db, { alice });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  assert.equal(await profileMobile(db, alice.subject), null, 'no number yet');
  const me = (await call('alice', 'GET', '/api/members')).body[0];
  await call('alice', 'PATCH', `/api/members/${me.id}`, { mobile: '(619) 555-0142' });
  assert.equal(await profileMobile(db, alice.subject), '+16195550142');
});

test('a first sign-in code goes only to the invitation the person opened; another company cannot redirect it; a proved number sticks', async () => {
  const db = await freshDb();
  // Alpha invites nofactor@example.com with their real mobile. Then Mallory, owner of another company, invites the
  // same address with her own number (newer), hoping to receive the code (security review, 2026-12-10).
  const { call } = testApp(db, { alice: person('alice'), mallory: person('mallory') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('mallory', 'POST', '/api/signup', { companyName: 'Mallory Co' });
  // Invited as office (who always need a code at sign-in; crew come in first, see the crew-first test below).
  const real = (await call('alice', 'POST', '/api/invitations', { email: 'NoFactor@example.com', mobile: '(619) 555-0177', role: 'office' })).body;
  assert.equal((await call('mallory', 'POST', '/api/invitations', { email: 'nofactor@example.com', mobile: '(415) 555-0666', role: 'office' })).status, 200);

  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const sent = [];
  const textCodes = { configured: true, start: async (to) => { sent.push(to); return true; }, check: async () => 'approved' };
  // No mobileFor given: the real choice (signInMobile) is used.
  const auth = createAuth({ db, workos, textCodes });
  const app = createApp({ db, resolveSession: auth.resolveSession, auth });
  const signIn = async (query = '') => {
    const jar = new Map();
    const keep = (res) => { for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); jar.set(pair.slice(0, i), pair.slice(i + 1)); } };
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const start = await app.request(`${ORIGIN}/auth/login${query}`); keep(start);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const back = await app.request(`${ORIGIN}/auth/callback?code=code-nofactor&state=${state}`, { headers: { cookie: cookie() } }); keep(back);
    return { back, cookie };
  };
  // Without the invitation link and with two companies offering different numbers: the e-mail alone cannot choose, so no code.
  assert.equal((await signIn()).back.status, 403);
  assert.deepEqual(sent, []);
  // Mallory's invitation token is not the one opened; a made-up token finds nothing either.
  assert.equal((await signIn(`?invite=${'0'.repeat(64)}`)).back.status, 403);
  // From Alpha's invitation link: the code goes to the number on that invitation, never Mallory's.
  const { back, cookie } = await signIn(`?invite=${real.token}`);
  assert.equal(back.headers.get('location'), '/auth/text');
  assert.deepEqual(sent, ['+16195550177']);
  // The code page and a resend keep to the same number.
  assert.equal((await app.request(`${ORIGIN}/auth/text/resend`, { method: 'POST', headers: { cookie: cookie() } })).status, 200);
  assert.deepEqual(sent, ['+16195550177', '+16195550177']);
  // Accepted: that number is now the person's own sign-in number.
  const done = await app.request(`${ORIGIN}/auth/text`, { method: 'POST', headers: { cookie: cookie(), 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=123456' });
  assert.equal(done.status, 303);
  assert.equal((await db.query("SELECT signin_mobile FROM users WHERE auth_subject = 'user_nofactor'")).rows[0].signin_mobile, '+16195550177');
  // Later, whatever any company puts on a Team profile, codes keep going to the proved number.
  await db.query("INSERT INTO memberships (company_id, user_id, role, mobile) SELECT c.id, u.id, 'crew', '+14155550666' FROM companies c, users u WHERE c.name = 'Mallory Co' AND u.auth_subject = 'user_nofactor'");
  sent.length = 0;
  await signIn();
  assert.deepEqual(sent, ['+16195550177']);
});

test('someone invited to start a company gets their first sign-in code at the mobile on that invitation', async () => {
  const db = await freshDb();
  await db.query("INSERT INTO company_invites (email, mobile, expires_at) VALUES ('nofactor@example.com', '+16195550188', now() + interval '7 days')");
  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const sent = [];
  const textCodes = { configured: true, start: async (to) => { sent.push(to); return true; }, check: async () => 'approved' };
  const auth = createAuth({ db, workos, textCodes });
  const app = createApp({ db, resolveSession: auth.resolveSession, auth });
  const start = await app.request(`${ORIGIN}/auth/login`);
  const cookie = start.headers.getSetCookie().map((l) => l.split(';')[0]).join('; ');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const back = await app.request(`${ORIGIN}/auth/callback?code=code-nofactor&state=${state}`, { headers: { cookie } });
  assert.equal(back.headers.get('location'), '/auth/text');
  assert.deepEqual(sent, ['+16195550188']);
});

test('a first sign-in without the invitation link texts the only pending invitation for that e-mail', async () => {
  const { signInMobile } = await import('../src/auth/routes.js');
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), mallory: person('mallory') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('mallory', 'POST', '/api/signup', { companyName: 'Mallory Co' });
  assert.equal(await signInMobile(db, 'user_new', 'crew@example.com'), null, 'not invited: no number');
  await call('alice', 'POST', '/api/invitations', { email: 'Crew@example.com', mobile: '(619) 555-0177', role: 'crew' });
  assert.equal(await signInMobile(db, 'user_new', 'crew@example.com'), '+16195550177', 'one invitation: its number, link or not');
  await call('mallory', 'POST', '/api/invitations', { email: 'crew@example.com', mobile: '(415) 555-0666', role: 'crew' });
  assert.equal(await signInMobile(db, 'user_new', 'crew@example.com'), null, 'two numbers on offer: the link must choose');
});

test('crew come in first on their password, then confirm their own phone; from then on a code is needed', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('alice', 'POST', '/api/invitations', { email: 'nofactor@example.com', mobile: '(619) 555-0177', role: 'crew' });
  const provider = fakeWorkos(PEOPLE);
  const workos = createWorkos({ apiKey: 'sk_test_key', clientId: 'client_123', fetch: provider.fetch });
  const sent = [];
  const textCodes = { configured: true, lastError: () => null, start: async (to) => { sent.push(to); return true; }, check: async (to, code) => (code === '123456' ? 'approved' : 'wrong') };
  const auth = createAuth({ db, workos, textCodes });
  const app = createApp({ db, resolveSession: auth.resolveSession, auth, textCodes });
  const signIn = async () => {
    const jar = new Map();
    const keep = (res) => { for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); jar.set(pair.slice(0, i), pair.slice(i + 1)); } };
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const start = await app.request(`${ORIGIN}/auth/login`); keep(start);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const back = await app.request(`${ORIGIN}/auth/callback?code=code-nofactor&state=${state}`, { headers: { cookie: cookie() } }); keep(back);
    const api = (method, path, body) => app.request(`${ORIGIN}${path}`, { method, headers: { cookie: cookie(), origin: ORIGIN, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { back, api };
  };
  // First sign-in: no text, straight in; they join and are asked to confirm a phone.
  const first = await signIn();
  assert.deepEqual([first.back.status, first.back.headers.get('location'), sent.length], [302, '/', 0]);
  const mine = await (await first.api('GET', '/api/invitations/mine')).json();
  assert.equal((await first.api('POST', '/api/invitations/accept', { invitationId: mine[0].id })).status, 200);
  const me = await (await first.api('GET', '/api/me')).json();
  assert.deepEqual([me.phoneConfirmed, me.phoneAsk, me.phoneOnProfile], [false, true, '+16195550177']);
  // They confirm a number of their own choosing with a texted code.
  assert.equal((await first.api('POST', '/api/me/phone/send', { mobile: '(661) 555-0101' })).status, 200);
  assert.deepEqual(sent, ['+16615550101']);
  assert.equal((await first.api('POST', '/api/me/phone/check', { mobile: '(661) 555-0101', code: '000000' })).status, 400, 'wrong code');
  assert.equal((await first.api('POST', '/api/me/phone/check', { mobile: '(661) 555-0101', code: '123456' })).status, 200);
  assert.equal((await first.api('POST', '/api/me/phone/send', { mobile: '(415) 555-0666' })).status, 409, 'a confirmed phone cannot be swapped with the password alone');
  // Under Security, within 10 minutes of signing in, they change it by proving the new number the same way.
  assert.equal((await first.api('POST', '/api/me/phone/send', { mobile: '(661) 555-0102', change: true })).status, 200);
  assert.equal((await first.api('POST', '/api/me/phone/check', { mobile: '(661) 555-0102', code: '123456', change: true })).status, 200);
  assert.equal((await db.query("SELECT signin_mobile FROM users WHERE auth_subject = 'user_nofactor'")).rows[0].signin_mobile, '+16615550102');
  // Later in the same session, a change asks for a fresh sign-in first.
  await withSystem(db, (tx) => tx.query("UPDATE sessions SET created_at = now() - interval '11 minutes'"));
  assert.equal((await first.api('POST', '/api/me/phone/send', { mobile: '(415) 555-0666', change: true })).status, 403);
  // Next sign-in needs the code, at the confirmed number.
  const second = await signIn();
  assert.equal(second.back.headers.get('location'), '/auth/text');
  assert.deepEqual(sent, ['+16615550101', '+16615550102', '+16615550102']);
  // The owner resets it; crew come in first again.
  const members = (await call('alice', 'GET', '/api/members')).body;
  const crew = members.find((m) => m.email === 'nofactor@example.com');
  assert.equal(crew.phoneConfirmed, true);
  assert.equal((await call('alice', 'POST', `/api/members/${crew.id}/reset-sign-in-phone`)).status, 200);
  const third = await signIn();
  assert.equal(third.back.headers.get('location'), '/');
});

test('someone nobody invited still needs a second step', async () => {
  const { secondStepRequired } = await import('../src/auth/routes.js');
  const db = await freshDb();
  assert.equal(await secondStepRequired(db, 'user_stranger', 'stranger@example.com'), true);
});

test('a new sign-in account with the same confirmed e-mail is linked to the existing person (staging to production)', async () => {
  const { relinkByEmail } = await import('../src/auth/routes.js');
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const before = (await db.query('SELECT id, email FROM users')).rows[0];
  assert.equal(await relinkByEmail(db, 'user_prod_alice', before.email.toUpperCase()), true);
  const after = (await db.query('SELECT id, auth_subject FROM users')).rows[0];
  assert.deepEqual([after.id, after.auth_subject], [before.id, 'user_prod_alice'], 'same person, new sign-in id');
  assert.equal(await relinkByEmail(db, 'user_prod_alice', before.email), false, 'already linked: nothing to do');
  assert.equal(await relinkByEmail(db, 'user_other', 'nobody@example.com'), false, 'unknown e-mail: nothing');
});

test('sign out everywhere ends every session of that person, on every device', async () => {
  const { signIn, browser, jar, provider } = await setup();
  await signIn('code-totp');
  const otherDevice = jar.get('__Host-gu_session');
  await signIn('code-totp');
  const thisDevice = jar.get('__Host-gu_session');
  assert.notEqual(otherDevice, thisDevice);

  assert.equal((await browser('POST', '/auth/logout-everywhere', { headers: { origin: 'https://evil.test' } })).status, 403, 'not from another website');
  const res = await browser('POST', '/auth/logout-everywhere', { headers: { origin: ORIGIN, accept: 'application/json' } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).redirect, `${ORIGIN}/`);
  assert.ok(provider.calls.some((x) => x.pathname === '/user_management/sessions/revoke'), 'WorkOS sessions are ended too');
  for (const token of [otherDevice, thisDevice]) {
    jar.set('__Host-gu_session', token);
    assert.equal((await browser('GET', '/api/me')).status, 401);
  }
});

test('Security: replace the authenticator app after a recent sign-in; the last second step cannot be removed', async () => {
  const { db, signIn, browser, provider } = await setup();
  await signIn('code-totp');
  const status = await (await browser('GET', '/auth/security')).json();
  assert.equal(status.signedInWith, 'authenticator');
  assert.equal(status.recent, true);
  assert.deepEqual(status.authenticators.map((a) => a.id), ['f_user_totp_0']);

  const post = (path, body) => browser('POST', path, { body, headers: { origin: ORIGIN } });
  const started = await post('/auth/security/authenticator', {});
  assert.equal(started.status, 200);
  assert.match((await started.json()).qrCode, /^data:image\//);
  assert.equal((await post('/auth/security/authenticator/verify', { code: '000000' })).status, 400, 'a wrong code adds nothing');
  assert.equal((await post('/auth/security/authenticator/verify', { code: '123 456' })).status, 200);
  assert.deepEqual(provider.listed('user_totp').map((f) => f.id), ['f_new_1'], 'the new app replaces the old one');
  assert.equal((await post('/auth/security/authenticator/verify', { code: '123456' })).status, 400, 'a setup is confirmed once');

  // Nobody invited this person, so they need a second step, and there is no number to text: the only app stays.
  const removed = await browser('DELETE', '/auth/security/authenticator/f_new_1', { headers: { origin: ORIGIN } });
  assert.equal(removed.status, 409);
  assert.equal((await browser('DELETE', '/auth/security/authenticator/f_someone_else', { headers: { origin: ORIGIN } })).status, 404);

  // Over 10 minutes after signing in, changes ask for a fresh sign-in.
  await withSystem(db, (tx) => tx.query("UPDATE sessions SET created_at = now() - interval '11 minutes'"));
  assert.equal((await post('/auth/security/authenticator', {})).status, 403);
  assert.equal((await browser('GET', '/auth/security')).status, 200, 'looking is still fine');
});
