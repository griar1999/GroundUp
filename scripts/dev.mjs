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
// talks to Dropbox or Intuit; the other services stay "cannot be connected yet".
// A stand-in for QuickBooks as well: a few made-up projects, invoices and cost lines.
const DEV_BOOKS = {
  Customer: [{ Id: '11', FullyQualifiedName: 'UPS Store:UPS 2318' }, { Id: '12', FullyQualifiedName: 'UPS Store:UPS 2179' }, { Id: '13', FullyQualifiedName: 'Riar, G:Stockdale remodel' }],
  Invoice: [
    { Id: '501', DocNumber: '1042', CustomerRef: { value: '11' }, TxnDate: '2026-11-18', DueDate: '2026-12-03', TotalAmt: 55000, Balance: 0, PrivateNote: 'Deposit' },
    { Id: '502', DocNumber: '1050', CustomerRef: { value: '11' }, TxnDate: '2026-12-02', DueDate: '2030-12-17', TotalAmt: 27500, Balance: 27500, PrivateNote: 'Progress 1' },
    { Id: '503', DocNumber: '1038', CustomerRef: { value: '11' }, TxnDate: '2026-11-03', DueDate: '2026-11-18', TotalAmt: 1850, Balance: 1850, PrivateNote: 'Permit fees' },
  ],
  Payment: [{ Id: '90', CustomerRef: { value: '11', name: 'UPS 2318' }, TxnDate: '2026-12-01', TotalAmt: 55000 }],
  Bill: [{ Id: '70', VendorRef: { name: 'Supply house' }, TxnDate: '2026-11-20', Line: [{ Id: '1', Amount: 9410.15, AccountBasedExpenseLineDetail: { CustomerRef: { value: '11' }, AccountRef: { name: 'Materials' } } }] }],
  Purchase: [{ Id: '81', PaymentType: 'CreditCard', EntityRef: { name: 'Home Depot' }, TxnDate: '2026-11-20', TotalAmt: 1284.37, Line: [{ Id: '1', Amount: 1284.37, AccountBasedExpenseLineDetail: { AccountRef: { name: 'Materials' } } }] }, { Id: '80', PaymentType: 'Check', DocNumber: '2291', EntityRef: { name: 'Sparks Electric' }, TotalAmt: 7600, TxnDate: '2026-11-25', Line: [{ Id: '1', Amount: 7600, AccountBasedExpenseLineDetail: { CustomerRef: { value: '11' }, AccountRef: { name: 'Subcontractors' } } }] }],
};
const devFetch = async (address) => {
  const url = String(address);
  if (url.includes('/query?')) {
    const sql = new URL(url).searchParams.get('query');
    const entity = sql.match(/from (\w+)/)[1];
    const ids = sql.match(/CustomerRef in \(([^)]*)\)/)?.[1];
    return new Response(JSON.stringify({ QueryResponse: { [entity]: (DEV_BOOKS[entity] ?? []).filter((r) => !ids || ids.includes(`'${r.CustomerRef.value}'`)) } }), { status: 200 });
  }
  // Stand-in Monday.com: one board with two items, one of them with a file.
  if (url.includes('monday-files.example')) return new Response(new TextEncoder().encode('%PDF-1.4 dev contract'), { status: 200 });
  if (url.includes('api.monday.com')) {
    const cell = (title, text, type = 'text', more = {}) => ({ column: { title }, text, type, ...more });
    const items = [
      { id: '1', name: 'UPS 8166', group: { title: 'Active' }, assets: [{ id: '501', name: 'Contract 8166.pdf' }], updates: [{ text_body: 'Permit picked up', created_at: '2026-01-05T10:00:00Z', creator: { name: 'Dev Person' } }],
        column_values: [cell('City', 'Santa Clarita'), cell('Client', 'The UPS Store'), cell('Const. Date', '2026-01-12 07:00', 'date'), cell('Payment', '50% Received', 'status'), cell('Floor Schedule', '2026-02-02', 'date'), cell('Floor Delivered', 'Scheduled', 'status'), cell('Contract', 'Contract 8166.pdf', 'file', { files: [{ asset_id: '501', name: 'Contract 8166.pdf' }] })],
        subitems: [{ name: 'Bid Awarded - Contract', column_values: [cell('Status', 'Done', 'status', { is_done: true })] }, { name: 'Electrical Plans', column_values: [cell('Date', '2026-01-20', 'date')] }] },
      { id: '2', name: 'UPS 8157', group: { title: 'Active' }, column_values: [cell('City', 'Bakersfield')], subitems: [] },
    ];
    return new Response(JSON.stringify({ data: { me: { account: { name: 'Dev Monday' } }, assets: [{ id: '501', public_url: 'https://monday-files.example/501', file_size: 21 }], boards: [{ id: '77', name: 'UPS Projects', items_count: 2, type: 'board', items_page: { cursor: null, items } }] } }), { status: 200 });
  }
  // Stand-in Google: one spreadsheet with a Checks tab.
  if (url.includes('sheets.googleapis.com') && url.includes('/values/')) return new Response(JSON.stringify({ values: [['Timestamp', 'Check #', 'Amount:', 'Category', 'Payable:', 'Description:', 'Invoice #', 'Project'], ['11/25/2026', '2291', '$7,600.00', 'Subcontractors', 'Sparks Electric', 'Rough-in', '881', 'UPS2318'], ['11/28/2026', '2292', '$950.00', 'Rent', 'Cardinal Capital', '', '', ''], ['', '', '', '', 'No amount', '', '', '']] }), { status: 200 });
  if (url.includes('sheets.googleapis.com')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 7, title: 'Checks' } }] }), { status: 200 });
  if (url.includes('userinfo')) return new Response(JSON.stringify({ email: 'dev@example.com' }), { status: 200 });
  if (url.includes('/companyinfo/')) return new Response(JSON.stringify({ CompanyInfo: { CompanyName: 'Dev Books, Inc' } }), { status: 200 });
  return new Response(JSON.stringify(url.includes('get_current_account') ? { name: { display_name: 'Dev Dropbox' } } : { access_token: 'dev', refresh_token: 'dev' }), { status: 200 });
};
const connectors = createConnectors(
  { CONNECTIONS_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'), DROPBOX_CLIENT_ID: 'dev', DROPBOX_CLIENT_SECRET: 'dev', QUICKBOOKS_CLIENT_ID: 'dev', QUICKBOOKS_CLIENT_SECRET: 'dev', GOOGLE_CLIENT_ID: 'dev', GOOGLE_CLIENT_SECRET: 'dev', MONDAY_CLIENT_ID: 'dev', MONDAY_CLIENT_SECRET: 'dev' },
  devFetch,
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
