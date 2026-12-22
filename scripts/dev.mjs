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

import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { PGlite } from '@electric-sql/pglite';
import { migrate } from '../src/db/migrate.js';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/auth/routes.js';
import { createConnectors } from '../src/services/connections.js';
import { createTexter } from '../src/services/sms.js';

const PORT = Number(process.env.PORT ?? 8787);

const PEOPLE = {
  olivia: { id: 'dev_olivia', email: 'olivia.owner@example.com', first_name: 'Olivia', last_name: 'Owner' },
  carlos: { id: 'dev_carlos', email: 'carlos.crew@example.com', first_name: 'Carlos', last_name: 'Crew' },
  priya: { id: 'dev_priya', email: 'priya.pm@example.com', first_name: 'Priya', last_name: 'Manager' },
};

const devFactors = new Map();
const devPending = new Map();
const devWorkos = {
  authorizeUrl: ({ redirectUri, state }) => `/dev/sign-in?${new URLSearchParams({ redirect_uri: redirectUri, state })}`,
  async exchangeCode({ code }) {
    const person = PEOPLE[code];
    if (!person) throw Object.assign(new Error('unknown dev person'), { status: 400, code: 'invalid_grant' });
    return { user: { ...person, email_verified: true }, accessToken: '', authenticationMethod: 'Passkey', impersonated: false };
  },
  // Authenticator apps for the Security screen: any setup is confirmed by the code 123456.
  listAuthFactors: async (userId) => devFactors.get(userId) ?? [],
  async enrollAuthenticator(userId) {
    const id = `dev_factor_${Date.now()}`;
    devPending.set(`dev_ch_${id}`, { id, userId });
    // A 1x1 white PNG stands in for the QR code.
    return { factorId: id, challengeId: `dev_ch_${id}`, secret: 'DEVSECRETKEY', qrCode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=' };
  },
  async verifyChallenge(challengeId, code) {
    const p = devPending.get(challengeId);
    if (!p || code !== '123456') return { valid: false, factorId: p?.id ?? '' };
    devFactors.set(p.userId, [...(devFactors.get(p.userId) ?? []), { id: p.id, type: 'totp', created_at: new Date().toISOString() }]);
    return { valid: true, factorId: p.id };
  },
  async deleteAuthFactor(id) {
    for (const [user, list] of devFactors) devFactors.set(user, list.filter((x) => x.id !== id));
  },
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
const DEV_MAIL = new Map();
// A 1x1 picture (PNG) for sample photo attachments.
const DEV_PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const devFetch = async (address, init) => {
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
  // Stand-in Gmail: two conversations about the sample job; whatever is sent joins or starts one.
  if (url.includes('gmail.googleapis.com')) {
    const b64url = (text) => Buffer.from(text, 'utf8').toString('base64url');
    const message = (id, at, labels, subject, from, text, files = [], html = '') => ({ id, internalDate: String(Date.parse(at)), labelIds: labels, snippet: text.slice(0, 90), payload: { headers: [{ name: 'Subject', value: subject }, { name: 'From', value: from }, { name: 'To', value: 'dev@example.com' }, { name: 'Message-ID', value: `<${id}@example.com>` }], parts: [{ mimeType: 'text/plain', body: { data: b64url(text) } }, ...(html ? [{ mimeType: 'text/html', body: { data: b64url(html) } }] : []), ...files.map((filename) => (/\.jpe?g$/i.test(filename) ? { mimeType: 'image/jpeg', filename, body: { attachmentId: 'photo', size: 900 } } : { mimeType: 'application/pdf', filename, body: { attachmentId: 'a' } }))] } });
    // A sample photo (a small warm-toned picture) for photo attachments; a PDF for the rest.
    if (url.includes('/attachments/photo')) return new Response(JSON.stringify({ data: DEV_PHOTO.toString('base64url') }), { status: 200 });
    if (url.includes('/attachments/')) return new Response(JSON.stringify({ data: b64url('%PDF-1.4 dev attachment') }), { status: 200 });
    // Drafts: the sample draft can be found, saved again and removed.
    if (url.includes('/drafts')) {
      if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ drafts: [{ id: 'draft1', message: { id: 'm6' } }] }), { status: 200 });
      if (init.method === 'DELETE') { DEV_MAIL.delete('dev5'); return new Response('', { status: 200 }); }
      return new Response(JSON.stringify({ id: 'draft1', message: { id: 'm6', threadId: 'dev5' } }), { status: 200 });
    }
    if (!DEV_MAIL.seeded) {
      DEV_MAIL.seeded = true;
      DEV_MAIL.set('dev1', [
        message('m1', '2026-12-03T17:12:00Z', ['INBOX'], 'UPS 6626 floor schedule', 'Eddie Sample <eddie@example.com>', 'Can you confirm the floor install date for store 6626? The franchisee is asking.'),
        message('m2', '2026-12-03T18:40:00Z', ['SENT'], 'Re: UPS 6626 floor schedule', 'dev@example.com', 'Floor is scheduled for Jan 7. I will send the updated schedule today.'),
        message('m3', '2026-12-04T16:05:00Z', ['INBOX', 'UNREAD'], 'Re: UPS 6626 floor schedule', 'Eddie Sample <eddie@example.com>', 'Perfect, thank you. Please copy the owner on the schedule.', ['schedule-rev2.pdf'], '<p>Perfect, <b>thank you</b>. Please copy the owner on the schedule.</p><table border="1" cellpadding="4"><tr><td>Floor</td><td>Jan 7</td></tr><tr><td>Fixtures</td><td>Jan 12</td></tr></table><p style="color:#5b6679">Eddie Sample<br>Project Coordinator</p><script>document.title="x"</script><img src="https://tracker.example/p.gif" width="1" height="1">'),
      ]);
      DEV_MAIL.set('dev2', [message('m4', '2026-12-02T18:00:00Z', ['SENT'], 'UPS 6626 permit update', 'dev@example.com', 'Permits were approved this morning.')]);
      DEV_MAIL.get('dev2')[0].payload.headers[2].value = 'eddie@example.com';
      DEV_MAIL.set('dev4', [message('m5', '2026-12-01T18:00:00Z', ['INBOX', 'UNREAD', 'STARRED'], 'Permit #24-1187 approved', 'City Permits <permits@example.com>', 'Your permit application has been approved. Attached is the stamped set.', ['permit.pdf'])]);
      DEV_MAIL.set('dev5', [message('m6', '2026-11-30T18:00:00Z', ['DRAFT'], 'Draft to the owner', 'dev@example.com', 'Hello, a quick note about')]);
      // Recent mail for the redesigned list (time groups, photo tile, delivery and meeting tiles, an invoice reply).
      const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
      DEV_MAIL.set('dev6', [message('m7', ago(1), ['INBOX', 'UNREAD'], 'UPS 6626 site photos, back room', 'Johnny Baklini <johnny@example.com>', "Here are the photos from this morning's walk.", ['back-room-1.jpg', 'back-room-2.jpg', 'back-room-3.jpg'])]);
      DEV_MAIL.set('dev7', [message('m8', ago(5), ['INBOX', 'UNREAD'], 'Order confirmation #8841', 'Ferguson <orders@example.com>', 'Thanks for your order. Delivery is scheduled for Tue, Dec 22.')]);
      DEV_MAIL.set('dev8', [message('m9', ago(30), ['INBOX'], 'Invitation: Site walkthrough @ Thu Dec 17, 2026 2pm', 'Paula PM <paula@example.com>', 'You have been invited to a walkthrough at the store.')]);
      DEV_MAIL.set('dev9', [message('m10', ago(50), ['INBOX'], 'Security alert: new sign-in', 'Google <no-reply@example.com>', 'A new device signed in to your account.')]);
      DEV_MAIL.set('dev10', [message('m11', ago(75), ['INBOX'], 'Re: UPS 6626 Invoice 1001', 'Eddie Sample <eddie@example.com>', "Received, we'll process payment on Friday.")]);
    }
    if (url.includes('/messages/send')) {
      const body = JSON.parse(init.body);
      const raw = Buffer.from(body.raw, 'base64url').toString('utf8');
      // The plain-text part: the whole body of a plain message, or the first part of a formatted one.
      const plain = raw.includes('multipart/alternative') ? raw.split('Content-Type: text/plain; charset=UTF-8')[1].split('\r\n\r\n')[1].split('\r\n--')[0] : raw.split('\r\n\r\n')[1];
      const text = Buffer.from(plain.replace(/\r\n/g, ''), 'base64').toString('utf8');
      const id = body.threadId ?? `sent${Date.now()}`;
      const made = message(`s${Date.now()}`, new Date().toISOString(), ['SENT'], body.threadId ? `Re: ${DEV_MAIL.get(id)[0].payload.headers[0].value}` : 'UPS 6626 - sent from Metivo', 'dev@example.com', text);
      made.payload.headers[2].value = 'eddie@example.com';
      DEV_MAIL.set(id, [...(DEV_MAIL.get(id) ?? []), made]);
      return new Response(JSON.stringify({ id: made.id, threadId: id }), { status: 200 });
    }
    if (url.includes('/profile')) return new Response(JSON.stringify({ emailAddress: 'dev@example.com', historyId: '1' }), { status: 200 });
    // Every sync is told that everything may have changed: fine for a handful of sample conversations.
    if (url.includes('/history?')) return new Response(JSON.stringify({ history: [{ id: '2', messages: [...DEV_MAIL.keys()].map((threadId) => ({ threadId })) }], historyId: '2' }), { status: 200 });
    if (url.includes('/threads?')) {
      const q = new URL(url).searchParams.get('q') ?? '';
      const subjectOf = (id) => DEV_MAIL.get(id)[0].payload.headers[0].value.toLowerCase();
      const hasFile = (id) => DEV_MAIL.get(id).some((m) => m.payload.parts.some((part) => part.filename));
      const ids = [...DEV_MAIL.keys()].filter((id) => (q.includes('has:attachment') ? hasFile(id) : !q || /^(newer_than|subject:|\{)/.test(q) || subjectOf(id).includes(q.toLowerCase())));
      return new Response(JSON.stringify({ threads: ids.map((id) => ({ id })) }), { status: 200 });
    }
    const change = url.match(/\/threads\/([^/?]+)\/(modify|trash|untrash)/);
    if (change && DEV_MAIL.has(change[1])) {
      const body = init?.body ? JSON.parse(init.body) : {};
      for (const m of DEV_MAIL.get(change[1])) {
        if (change[2] === 'trash') m.labelIds = [...m.labelIds.filter((l) => l !== 'INBOX'), 'TRASH'];
        else if (change[2] === 'untrash') m.labelIds = m.labelIds.filter((l) => l !== 'TRASH');
        else m.labelIds = [...m.labelIds.filter((l) => !(body.removeLabelIds ?? []).includes(l)), ...(body.addLabelIds ?? []).filter((l) => !m.labelIds.includes(l))];
      }
      return new Response('{}', { status: 200 });
    }
    const id = url.split('/threads/')[1]?.split('?')[0];
    return DEV_MAIL.has(id) ? new Response(JSON.stringify({ id, messages: DEV_MAIL.get(id) }), { status: 200 }) : new Response('{}', { status: 404 });
  }
  // Stand-in Google: one spreadsheet with a Checks tab.
  // The spreadsheet's two ledger tabs (labor and card), dated this month so the Money out screen has something to show.
  if (url.includes('sheets.googleapis.com') && url.includes('/values/') && /Labor|AMEX/.test(decodeURIComponent(url))) {
    const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const labor = [['Date', 'Pay Date', 'Name', 'Pay Rate', 'Days', 'Total', 'Paid Amount', 'Work hours/8.5', 'Location', 'Category'], [d(2), d(1), 'Sample Worker A', '$300.00', '5', '$1,500.00', '$1,500.00', '42.5', 'UPS2318', 'Labor'], [d(2), d(1), 'Sample Worker B', '$300.00', '4', '$1,200.00', '$1,200.00', '34', 'UPS2318', 'Labor'], [d(1), d(0), 'Sample Worker C', '$250.00', '5', '$1,250.00', '$1,250.00', '42.5', 'UPS9999', 'Labor'], [d(1), d(0), 'Sample Floor Co', '$3,600.00', '', '', '$3,600.00', '', 'UPS2318', 'Flooring']];
    const cards = [['DATE', 'Description', '', 'Project #', 'Matched', 'Amount'], [d(3), 'THE HOME DEPOT #6612SANTA CLARITA CA', 'Material', 'UPS2318', 'N', '$412.10'], [d(3), 'THE HOME DEPOT 1064 BAKERSFIELD CA', 'Material', 'UPS2318', 'Y', '$1,981.48'], [d(2), 'SHELL OIL 574', '', '', 'N', '$86.00'], [d(2), 'ONLINE PAYMENT - THANK YOU', '', 'Payment', 'N', '($5,000.00)'], [d(1), 'DROPBOX*KXS3SAN FRANCISCO CA', '', 'Subscription', 'Subscription', '$119.88'], [d(1), 'HAMPTON INN SANTA CLARITA CA', 'Lodging', 'UPS2318', 'N', '$725.66']];
    return new Response(JSON.stringify({ values: /Labor/.test(decodeURIComponent(url)) ? labor : cards }), { status: 200 });
  }
  if (url.includes('sheets.googleapis.com') && url.includes('/values/')) return new Response(JSON.stringify({ values: [['Timestamp', 'Check #', 'Amount:', 'Category', 'Payable:', 'Description:', 'Invoice #', 'Project'], ['11/25/2026', '2291', '$7,600.00', 'Subcontractors', 'Sparks Electric', 'Rough-in', '881', 'UPS2318'], ['11/28/2026', '2292', '$950.00', 'Rent', 'Cardinal Capital', '', '', ''], ['', '', '', '', 'No amount', '', '', '']] }), { status: 200 });
  if (url.includes('sheets.googleapis.com')) return new Response(JSON.stringify({ sheets: [{ properties: { sheetId: 7, title: 'Checks' } }, { properties: { sheetId: 8, title: 'Labor Ledger' } }, { properties: { sheetId: 9, title: 'AMEX Ledger' } }] }), { status: 200 });
  // Stand-in Dropbox folders and files (a job's Dropbox page; src/services/dropbox.js), read-only.
  if (url.includes('dropboxapi.com/2/files/list_folder')) {
    const ask = JSON.parse(init?.body ?? '{}');
    // A later read (with the cursor) finds nothing new.
    if (ask.cursor) return new Response(JSON.stringify({ entries: [], cursor: 'dev', has_more: false }), { status: 200 });
    const path = String(ask.path ?? '').toLowerCase();
    const inside = DEV_DROPBOX.filter((e) => {
      const parent = e.path.slice(0, e.path.lastIndexOf('/')).toLowerCase();
      return ask.recursive ? e.path.toLowerCase().startsWith(`${path}/`) : parent === path;
    });
    return new Response(JSON.stringify({ entries: inside.map((e) => ({ '.tag': e.tag, name: e.path.split('/').at(-1), path_display: e.path, path_lower: e.path.toLowerCase(), id: `id:${e.path.toLowerCase()}`, size: e.size ?? 0 })), cursor: 'dev', has_more: false }), { status: 200 });
  }
  // One folder by path or by its stand-in id ("id:" + the path), as job folders are followed (0081).
  if (url.includes('dropboxapi.com/2/files/get_metadata')) {
    const want = String(JSON.parse(init?.body ?? '{}').path ?? '').toLowerCase().replace(/^id:/, '');
    const hit = DEV_DROPBOX.find((e) => e.path.toLowerCase() === want);
    if (!hit) return new Response('{}', { status: 409 });
    return new Response(JSON.stringify({ '.tag': hit.tag, name: hit.path.split('/').at(-1), path_display: hit.path, path_lower: hit.path.toLowerCase(), id: `id:${hit.path.toLowerCase()}` }), { status: 200 });
  }
  // Files saved or moved into Dropbox (Files > Move to folder, copies of new job files) join the stand-in tree.
  if (url.includes('content.dropboxapi.com/2/files/upload')) {
    const to = JSON.parse(init.headers['dropbox-api-arg']).path;
    DEV_DROPBOX.push({ tag: 'file', path: to, size: 1000 });
    return new Response(JSON.stringify({ path_display: to, id: `id:${to.toLowerCase()}` }), { status: 200 });
  }
  if (url.includes('dropboxapi.com/2/files/move_v2')) {
    const { from_path: from, to_path: to } = JSON.parse(init.body);
    const hit = DEV_DROPBOX.find((e) => `id:${e.path.toLowerCase()}` === from.toLowerCase() || e.path.toLowerCase() === from.toLowerCase());
    if (!hit) return new Response('{}', { status: 409 });
    hit.path = to;
    return new Response(JSON.stringify({ metadata: { '.tag': 'file', path_display: to, id: `id:${to.toLowerCase()}` } }), { status: 200 });
  }
  if (url.includes('content.dropboxapi.com/2/files/download')) return new Response(new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'), { status: 200 });
  if (url.includes('userinfo')) return new Response(JSON.stringify({ email: 'dev@example.com' }), { status: 200 });
  if (url.includes('/companyinfo/')) return new Response(JSON.stringify({ CompanyInfo: { CompanyName: 'Dev Books, Inc' } }), { status: 200 });
  return new Response(JSON.stringify(url.includes('get_current_account') ? { name: { display_name: 'Dev Dropbox' } } : { access_token: 'dev', refresh_token: 'dev', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify' }), { status: 200 });
};
const DEV_DROPBOX = [
  { tag: 'folder', path: '/Jobs' }, { tag: 'folder', path: '/Jobs/UPS 2318' }, { tag: 'folder', path: '/Jobs/UPS 2318/Plans' },
  { tag: 'file', path: '/Jobs/UPS 2318/Plans/A1 Floor plan.pdf', size: 52000 }, { tag: 'file', path: '/Jobs/UPS 2318/Scope.pdf', size: 8000 },
  { tag: 'file', path: '/Jobs/UPS 2318/notes.txt', size: 300 }, { tag: 'file', path: '/Readme.pdf', size: 4000 },
  // The owner's layout (Settings > Connections > Dropbox > Job folders): Ventures/Tectura/<client>/Approved|Completed.
  { tag: 'folder', path: '/Ventures' }, { tag: 'folder', path: '/Ventures/Tectura' }, { tag: 'folder', path: '/Ventures/Tectura/UPS Stores' },
  { tag: 'folder', path: '/Ventures/Tectura/UPS Stores/Approved' }, { tag: 'folder', path: '/Ventures/Tectura/UPS Stores/Completed' },
  { tag: 'folder', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita' },
  { tag: 'file', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita/Permit.pdf', size: 9000 },
  { tag: 'folder', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita/Permits' },
  { tag: 'folder', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita/Site photos' },
  { tag: 'file', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita/Model.skp', size: 9000 },
  { tag: 'file', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita/Permits/Electrical permit.pdf', size: 9000 },
  { tag: 'folder', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita/Permits/Inspections' },
  { tag: 'file', path: '/Ventures/Tectura/UPS Stores/Approved/UPS 2318 - Santa Clarita/Permits/Inspections/Final.pdf', size: 9000 },
  { tag: 'folder', path: '/Ventures/Tectura/UPS Stores/Completed/UPS 4410 Old store' },
];
const connectors = createConnectors(
  { CONNECTIONS_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'), DROPBOX_CLIENT_ID: 'dev', DROPBOX_CLIENT_SECRET: 'dev', QUICKBOOKS_CLIENT_ID: 'dev', QUICKBOOKS_CLIENT_SECRET: 'dev', GOOGLE_CLIENT_ID: 'dev', GOOGLE_CLIENT_SECRET: 'dev', MONDAY_CLIENT_ID: 'dev', MONDAY_CLIENT_SECRET: 'dev' },
  devFetch,
);
// Stand-in Twilio: texts are kept in memory and listed at /dev/texts instead of being sent.
const DEV_TEXTS = [];
const texter = createTexter({ TWILIO_ACCOUNT_SID: 'ACdev', TWILIO_AUTH_TOKEN: 'dev', TWILIO_FROM: '+15550001111' }, async (address, init) => {
  const form = new URLSearchParams(init.body);
  DEV_TEXTS.push({ to: form.get('To'), body: form.get('Body') });
  return new Response('{}', { status: 201 });
});
// Stand-in receipt reader: answers every picture with the same small Home Depot receipt, so the screens can be tried without an API key.
// Stand-in quote reader: prices every scope item at $1,000 a line except the last, which it reads as excluded.
const readQuote = async (bytes, scope) => ({ prices: Object.fromEntries(scope.map((s, i) => [s.key, i === scope.length - 1 ? null : 100000 * (i + 1)])), exclusions: 'Read from the PDF (stand-in reader)', scheduleWeeks: 6, totalCents: 0, lumpSum: false });
// Stand-in plan reader (the plan viewer's Ask): says what it was given, so the screens can be tried without an API key.
const askPlans = async (bytes, mime, q) => ({ answer: `Stand-in answer to "${q.question}" from ${mime === 'application/pdf' ? 'the whole set' : `a sheet picture${q.extra.length ? ' and a zoomed picture' : ''}`}.`, sheets: ['A1.1'], assumptions: ['Stand-in reader: no real reading was done.'], confidence: 'medium' });
// Stand-in submittal check.
const checkSubmittal = async () => ({ summary: 'Stand-in check.', items: [{ requirement: 'Finish 626', status: 'differs', found: '613 shown (stand-in)', page: 2 }] });
const reader = { configured: true, readQuote, askPlans, checkSubmittal, read: async () => ({ job: 'PO 0002', supplier: 'Home Depot', date: new Date().toISOString().slice(0, 10), totalCents: 53000, taxCents: 2776, lines: [{ description: 'Thinset mortar 50 lb', qty: 6, unitCents: 2498 }, { description: 'Tile spacers 1/8 in', qty: 4, unitCents: 647 }, { description: 'Grout, charcoal 25 lb', qty: 5, unitCents: 3250 }, { description: 'Corner trim 8 ft', qty: 9, unitCents: 1822 }] }) };
const app = createApp({ db, resolveSession: auth.resolveSession, auth, connectors, texter, reader });
app.get('/dev/texts', (c) => c.json(DEV_TEXTS));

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

// The live site's security headers (public/_headers) on the app's own pages here too, so a screen that relies on
// something they block, such as an inline style, fails on this machine as it would on the phone.
const liveHeaders = Object.fromEntries(readFileSync('./public/_headers', 'utf8').split('\n').filter((l) => /^\s+[\w-]+:\s/.test(l)).map((l) => { const [k, ...v] = l.trim().split(': '); return [k, v.join(': ')]; }));
app.use('/*', async (c, next) => {
  await next();
  if ((c.res.headers.get('content-type') ?? '').includes('text/html')) c.res.headers.set('Content-Security-Policy', liveHeaders['Content-Security-Policy']);
});
// ASSETS=dist serves the minified build (npm run build), to check exactly what the live site will serve.
const ASSETS = process.env.ASSETS ?? './public';
app.use('/*', serveStatic({ root: ASSETS }));
// Same as "single-page-application" in wrangler.jsonc: unknown paths such as
// /invite get the app shell.
app.get('*', serveStatic({ path: `${ASSETS}/index.html` }));

serve({ fetch: app.fetch, port: PORT }, () => console.log(`Metivo dev server: http://localhost:${PORT}`));
