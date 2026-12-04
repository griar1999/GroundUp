// tests/helpers.mjs
// Shared setup for the test suite: an in-memory Postgres (PGlite) with the real
// migrations applied, and an app wired to a fake login session.
//
// PGlite is real Postgres compiled to run inside Node, so row-level security,
// roles and constraints behave as they do in production.

import { PGlite } from '@electric-sql/pglite';
import { migrate } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';

export async function freshDb() {
  const db = new PGlite();
  await migrate(db);
  return db;
}

/**
 * Builds an app whose "signed-in user" is chosen per request with the
 * x-test-user header. This header exists only in this fake resolver; the
 * production resolver ignores request headers for identity.
 */
export function testApp(db, sessions, extra = {}) {
  const app = createApp({
    ...extra,
    db,
    resolveSession: async (req) => sessions[req.headers.get('x-test-user')] ?? null,
  });
  const call = async (user, method, path, body, headers = {}) => {
    const res = await app.request(path, {
      method,
      headers: { 'x-test-user': user, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    // Files come back as bytes, not JSON; hand those to the test as text.
    const isJson = (res.headers.get('content-type') ?? '').includes('json');
    return { status: res.status, body: text ? (isJson ? JSON.parse(text) : text) : null, headers: res.headers };
  };
  return { app, call };
}

export const person = (key, extra = {}) => ({
  subject: `auth|${key}`,
  email: `${key}@example.com`,
  name: key,
  mfa: true,
  ...extra,
});
