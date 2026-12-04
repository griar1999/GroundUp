// scripts/dev.mjs
// Runs Metivo on this computer for trying the screens: `npm run dev`, then
// open http://localhost:8787. Nothing here is deployed; production wiring is
// src/worker.js.
//
// Differences from production, all confined to this file:
//   * The database is PGlite in memory (same migrations, empty on each start).
//   * WorkOS is replaced by a stand-in whose "sign-in page" is a list of
//     made-up people to click. The real sign-in routes, sessions, cookies and
//     two-factor rule from src/auth still run, so the screens behave as they
//     do in production. Never copy this stand-in into the Worker.

import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { PGlite } from '@electric-sql/pglite';
import { migrate } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/auth/routes.js';
import { createConnectors } from '../src/services/connections.js';

const PORT = Number(process.env.PORT ?? 8787);

const PEOPLE = {
  olivia: { id: 'dev_olivia', email: 'olivia.owner@example.com', first_name: 'Olivia', last_name: 'Owner' },
  carlos: { id: 'dev_carlos', email: 'carlos.crew@example.com', first_name: 'Carlos', last_name: 'Crew' },
  priya: { id: 'dev_priya', email: 'priya.pm@example.com', first_name: 'Priya', last_name: 'Manager' },
};

const devWorkos = {
  authorizeUrl: ({ redirectUri, state }) => `/dev/sign-in?${new URLSearchParams({ redirect_uri: redirectUri, state })}`,
  async exchangeCode({ code }) {
    const person = PEOPLE[code];
    if (!person) throw Object.assign(new Error('unknown dev person'), { status: 400, code: 'invalid_grant' });
    return { user: { ...person, email_verified: true }, accessToken: '', authenticationMethod: 'Passkey', impersonated: false };
  },
  listAuthFactors: async () => [],
  revokeSession: async () => {},
  logoutUrl: ({ returnTo }) => returnTo,
};

const db = new PGlite();
await migrate(db);
// Olivia doubles as the Metivo admin here so the admin screens can be
// tried. In production the flag is set by hand in the database.
await db.query("INSERT INTO users (auth_subject, email, full_name, is_platform_admin) VALUES ('dev_olivia', 'olivia.owner@example.com', 'Olivia Owner', true)");
const auth = createAuth({ db, workos: devWorkos });
// Connections: a throwaway key and a stand-in for Dropbox, so the connect
// round trip can be tried locally without a real Dropbox app. Nothing here
// talks to Dropbox; the other services stay "cannot be connected yet".
const connectors = createConnectors(
  { CONNECTIONS_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'), DROPBOX_CLIENT_ID: 'dev', DROPBOX_CLIENT_SECRET: 'dev' },
  async (url) => new Response(JSON.stringify(String(url).includes('get_current_account') ? { name: { display_name: 'Dev Dropbox' } } : { access_token: 'dev', refresh_token: 'dev' }), { status: 200 }),
);
const app = createApp({ db, resolveSession: auth.resolveSession, auth, connectors });

app.get('/dev/sign-in', (c) => {
  const redirect = new URL(c.req.query('redirect_uri'));
  const links = Object.entries(PEOPLE)
    .map(([key, p]) => {
      redirect.search = new URLSearchParams({ code: key, state: c.req.query('state') }).toString();
      return `<li><a href="${redirect.pathname}${redirect.search}">${p.first_name} ${p.last_name} (${p.email})</a></li>`;
    })
    .join('');
  return c.html(`<!doctype html><title>Dev sign-in</title><body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1 style="font-size:1.25rem">Dev sign-in (not WorkOS)</h1><p>Choose who to sign in as.</p><ul>${links}</ul></body>`);
});

app.use('/*', serveStatic({ root: './public' }));
// Same as "single-page-application" in wrangler.jsonc: unknown paths such as
// /invite get the app shell.
app.get('*', serveStatic({ path: './public/index.html' }));

serve({ fetch: app.fetch, port: PORT }, () => console.log(`Metivo dev server: http://localhost:${PORT}`));
