// The Mail section (src/services/mailbox.js): the index follows Gmail in small pieces, the
// list is cut by folder, opening marks read, actions change Gmail's labels, and every row is
// private to the person whose mailbox it is.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { withSystem } from '../src/db/tenant.js';
import { createReader } from '../src/services/receipts.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const b64url = (text) => Buffer.from(text, 'utf8').toString('base64url');

/** A stand-in Gmail holding conversations; records every change asked of it. */
function fakeGmail() {
  const g = { threads: new Map(), historyId: 100, history: [], asked: [], changed: [], sent: [], expired: false };
  g.put = (id, messages) => {
    g.threads.set(id, { id, messages: messages.map((m, i) => ({ id: `${id}-${i}`, threadId: id, internalDate: String(m.at), labelIds: [...m.labels], snippet: m.snippet ?? '', payload: { headers: [{ name: 'Subject', value: m.subject }, { name: 'From', value: m.from }, { name: 'To', value: m.to ?? 'alice@example.com' }], parts: [{ mimeType: 'text/plain', body: { data: b64url(m.text ?? m.snippet ?? '') } }, ...(m.files ?? []).map((filename) => ({ mimeType: 'application/pdf', filename, body: { attachmentId: 'a', size: 20 } }))] } })) });
    g.historyId += 1;
    g.history.push({ id: String(g.historyId), messages: [{ threadId: id }] });
  };
  g.fetch = async (url, init) => {
    const u = String(url);
    g.asked.push(u);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (u.includes('/messages/send')) { g.sent.push(Buffer.from(JSON.parse(init.body).raw, 'base64url').toString('utf8')); return json({ id: 's1', threadId: 'ts1' }); }
    if (u.includes('/attachments/')) return json({ data: b64url('%PDF-1.4 a test file') });
    if (u.includes('/profile')) return json({ emailAddress: 'alice@example.com', historyId: String(g.historyId) });
    if (u.includes('/history?')) {
      if (g.expired) return json({}, 404);
      const start = Number(new URL(u).searchParams.get('startHistoryId'));
      return json({ history: g.history.filter((r) => Number(r.id) > start), historyId: String(g.historyId) });
    }
    if (u.includes('/threads?')) {
      const params = new URL(u).searchParams;
      const q = params.get('q') ?? '';
      let ids = [...g.threads.keys()];
      if (q.includes('has:attachment')) ids = ids.filter((id) => g.threads.get(id).messages.some((m) => m.payload.parts.some((p) => p.filename)));
      else if (q && !q.startsWith('newer_than')) ids = ids.filter((id) => g.threads.get(id).messages.some((m) => m.payload.headers[0].value.toLowerCase().includes(q.toLowerCase())));
      const from = Number(params.get('pageToken') ?? 0);
      const max = Number(params.get('maxResults'));
      return json({ threads: ids.slice(from, from + max).map((id) => ({ id })), nextPageToken: from + max < ids.length ? String(from + max) : undefined });
    }
    const m = u.match(/\/threads\/([^/?]+)(?:\/(modify|trash|untrash))?/);
    if (m) {
      const t = g.threads.get(m[1]);
      if (!t) return json({}, 404);
      if (m[2]) {
        const body = init?.body ? JSON.parse(init.body) : {};
        g.changed.push([m[1], m[2], body]);
        for (const msg of t.messages) {
          if (m[2] === 'trash') msg.labelIds = [...msg.labelIds.filter((l) => l !== 'INBOX'), 'TRASH'];
          else if (m[2] === 'untrash') msg.labelIds = msg.labelIds.filter((l) => l !== 'TRASH');
          else msg.labelIds = [...msg.labelIds.filter((l) => !(body.removeLabelIds ?? []).includes(l)), ...(body.addLabelIds ?? []).filter((l) => !msg.labelIds.includes(l))];
        }
        return json({});
      }
      return json(t);
    }
    if (u.includes('userinfo')) return json({ email: 'alice@example.com' });
    // g.revoked: Google refuses the refresh, as when a mailbox's sign-in was revoked or expired.
    if (g.revoked && u.includes('oauth2.googleapis.com/token') && String(init?.body ?? '').includes('grant_type=refresh_token')) return json({ error: 'invalid_grant' }, 400);
    return json({ access_token: 'a', refresh_token: 'r', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.modify' });
  };
  return g;
}

async function setup(extra = {}) {
  const g = fakeGmail();
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, g.fetch);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { connectors, ...extra });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  const connect = async (user) => {
    const url = new URL((await call(user, 'POST', '/api/connections/gmail/connect')).body.url);
    await app.request(`/api/connections/callback?state=${url.searchParams.get('state')}&code=good`, { headers: { 'x-test-user': user } });
    return url;
  };
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  const other = (await call('alice', 'POST', '/api/projects', { name: 'UPS 0693' })).body;
  g.put('t1', [
    { at: Date.UTC(2026, 11, 3, 17), labels: ['INBOX'], subject: 'UPS 6626 floor schedule', from: 'Eddie Sample <eddie@example.com>', snippet: 'Can you confirm' },
    { at: Date.UTC(2026, 11, 3, 18), labels: ['SENT'], subject: 'Re: UPS 6626 floor schedule', from: 'alice@example.com', to: 'eddie@example.com', snippet: 'Jan 7' },
    { at: Date.UTC(2026, 11, 4, 16), labels: ['INBOX', 'UNREAD'], subject: 'Re: UPS 6626 floor schedule', from: 'Eddie Sample <eddie@example.com>', snippet: 'Perfect, thank you', files: ['schedule.pdf'] },
  ]);
  g.put('t2', [{ at: Date.UTC(2026, 11, 2, 18), labels: ['SENT'], subject: 'Lunch', from: 'alice@example.com', to: 'friend@example.com', snippet: 'Noon?' }]);
  g.put('t3', [{ at: Date.UTC(2026, 11, 1, 18), labels: ['INBOX', 'UNREAD', 'STARRED'], subject: 'Permit approved', from: 'City Permits <permits@example.com>', snippet: 'Approved' }]);
  g.put('t4', [{ at: Date.UTC(2026, 10, 30, 18), labels: ['DRAFT'], subject: 'Draft to owner', from: 'alice@example.com', snippet: 'Hello' }]);
  const syncAll = async (user) => { let r; let n = 0; do { r = (await call(user, 'POST', '/api/mail/sync')).body; n += 1; } while (r.more && n < 20); return r; };
  return { db, g, call, connect, job, other, syncAll };
}

test('the index follows Gmail and the list is cut by folder', async () => {
  const { g, call, connect, job, syncAll } = await setup();
  // Without a connection there is nothing, and Gmail is not asked.
  assert.deepEqual((await call('alice', 'POST', '/api/mail/sync')).body, { connected: false, more: false });
  assert.equal((await call('alice', 'GET', '/api/mail')).body.connected, false);
  assert.equal(g.asked.length, 0);

  const url = await connect('alice');
  assert.match(url.searchParams.get('scope'), /gmail\.modify/);
  // The full-mailbox scope, which could delete mail for good, is never asked for.
  assert.doesNotMatch(url.searchParams.get('scope'), /mail\.google\.com/);
  // The PDF that came with the conversation about UPS 6626 is saved into that job's Files (Other label).
  assert.deepEqual(await syncAll('alice'), { connected: true, more: false, saved: 1 });

  const inbox = (await call('alice', 'GET', '/api/mail?folder=inbox')).body;
  assert.deepEqual(inbox.threads.map((t) => t.id), ['t1', 't3']);
  assert.deepEqual(inbox.counts, { inbox: 2, unread: 2, drafts: 1 });
  const first = inbox.threads[0];
  assert.deepEqual([first.subject, first.senders, first.snippet, first.count, first.unread, first.starred, first.hasAttachment, first.projectId, first.jobName],
    ['UPS 6626 floor schedule', 'Eddie Sample, me', 'Perfect, thank you', 3, true, false, true, job.id, 'UPS 6626']);
  assert.equal(first.at, '2026-12-04T16:00:00.000Z');
  for (const [folder, ids] of [['starred', ['t3']], ['sent', ['t1', 't2']], ['drafts', ['t4']], ['all', ['t1', 't2', 't3', 't4']], ['trash', []]]) {
    assert.deepEqual((await call('alice', 'GET', `/api/mail?folder=${folder}`)).body.threads.map((t) => t.id), ids, folder);
  }
  assert.equal((await call('alice', 'GET', '/api/mail?folder=nope')).status, 400);
  assert.deepEqual((await call('alice', 'GET', '/api/mail/count')).body, { unread: 2 });
  // The index is built from headers; the full text is read only by the few-a-sync reading for jobs and files.
  assert.ok(g.asked.filter((u) => /\/threads\/t\d/.test(u) && !u.includes('format=full')).every((u) => u.includes('format=metadata')));

  // New mail and mail removed in Gmail arrive with the next sync.
  g.put('t5', [{ at: Date.UTC(2026, 11, 5, 18), labels: ['INBOX', 'UNREAD'], subject: 'UPS 0693 fixtures', from: 'Sample Franchisee <owner@example.com>', snippet: 'Tuesday' }]);
  g.threads.delete('t3');
  g.historyId += 1;
  g.history.push({ id: String(g.historyId), messagesDeleted: [{ message: { threadId: 't3' } }] });
  await syncAll('alice');
  assert.deepEqual((await call('alice', 'GET', '/api/mail')).body.threads.map((t) => [t.id, t.jobName]), [['t5', 'UPS 0693'], ['t1', 'UPS 6626']]);

  // When Gmail's history has expired the mailbox is read afresh.
  g.expired = true;
  assert.deepEqual((await call('alice', 'POST', '/api/mail/sync')).body, { connected: true, more: true });
  g.expired = false;
  assert.deepEqual(await syncAll('alice'), { connected: true, more: false });
  assert.equal((await call('alice', 'GET', '/api/mail?folder=all')).body.threads.length, 4);
});

test('a large mailbox is read a piece at a time', async () => {
  const { g, call, connect, syncAll } = await setup();
  for (let i = 0; i < 70; i += 1) g.put(`b${i}`, [{ at: Date.UTC(2026, 9, 1) + i * 60000, labels: ['INBOX'], subject: `Bulk ${i}`, from: 'x@example.com', snippet: '' }]);
  await connect('alice');
  g.asked.length = 0;
  const once = (await call('alice', 'POST', '/api/mail/sync')).body;
  assert.equal(once.more, true);
  // One call reads at most 30 conversations from Gmail.
  assert.ok(g.asked.filter((u) => /\/threads\/[^?]+\?format=metadata/.test(u)).length <= 30);
  // Plus at most 10 conversations read in full; while more wait, the answer says call again.
  assert.ok(g.asked.filter((u) => /\/threads\/[^?]+\?format=full/.test(u)).length <= 10);
  // The catch-up reads every conversation in full a piece at a time, then stops asking to be called again.
  assert.deepEqual(await syncAll('alice'), { connected: true, more: false });
  g.asked.length = 0;
  await call('alice', 'POST', '/api/mail/sync');
  assert.equal(g.asked.filter((u) => u.includes('format=full')).length, 0);
  assert.equal((await call('alice', 'GET', '/api/mail?folder=all')).body.threads.length, 50);
  const page = (await call('alice', 'GET', '/api/mail?folder=all')).body;
  assert.equal(page.more, true);
  const rest = (await call('alice', 'GET', `/api/mail?folder=all&before=${encodeURIComponent(page.threads[49].at)}`)).body;
  assert.equal(rest.threads.length, 24);
  assert.equal(rest.more, false);
});

test('opening marks read; actions change Gmail; nothing is deleted for good', async () => {
  const { g, call, connect, other, syncAll } = await setup();
  await connect('alice');
  await syncAll('alice');
  const opened = (await call('alice', 'GET', '/api/mail/threads/t1')).body;
  assert.equal(opened.messages.length, 3);
  assert.deepEqual(g.changed.pop(), ['t1', 'modify', { addLabelIds: [], removeLabelIds: ['UNREAD'] }]);
  assert.equal((await call('alice', 'GET', '/api/mail')).body.counts.inbox, 1);

  const act = async (action) => (await call('alice', 'PATCH', '/api/mail/threads/t1', { action })).body;
  assert.equal((await act('star')).starred, true);
  assert.equal((await act('unread')).unread, true);
  assert.ok(!(await act('archive')).labels.includes('INBOX'));
  assert.deepEqual((await call('alice', 'GET', '/api/mail')).body.threads.map((t) => t.id), ['t3']);
  assert.ok((await act('inbox')).labels.includes('INBOX'));
  assert.ok((await act('trash')).labels.includes('TRASH'));
  assert.deepEqual((await call('alice', 'GET', '/api/mail?folder=trash')).body.threads.map((t) => t.id), ['t1']);
  assert.ok(!(await call('alice', 'GET', '/api/mail?folder=all')).body.threads.some((t) => t.id === 't1'));
  await act('untrash');
  // Gmail was only ever asked to change labels or use Trash, never to delete.
  assert.ok(g.changed.every(([, kind]) => ['modify', 'trash', 'untrash'].includes(kind)));
  assert.ok(!g.asked.some((u) => /\/threads\/[^/?]+$/.test(u) || u.includes('batchDelete')));
  assert.equal((await call('alice', 'PATCH', '/api/mail/threads/t1', { action: 'delete' })).status, 400);
  assert.equal((await call('alice', 'PATCH', '/api/mail/threads/unknown', { action: 'star' })).status, 404);

  // Filing under a job sticks through later syncs; taking it off lets the subject decide again.
  assert.equal((await call('alice', 'PATCH', '/api/mail/threads/t1', { projectId: other.id })).body.jobName, 'UPS 0693');
  g.put('t1', g.threads.get('t1').messages.map((m) => ({ at: Number(m.internalDate), labels: m.labelIds, subject: m.payload.headers[0].value, from: m.payload.headers[1].value, snippet: m.snippet })));
  await syncAll('alice');
  assert.equal((await call('alice', 'GET', '/api/mail?folder=all')).body.threads.find((t) => t.id === 't1').jobName, 'UPS 0693');
  assert.equal((await call('alice', 'PATCH', '/api/mail/threads/t1', { projectId: 'not-a-job' })).status, 404);
  assert.equal((await call('alice', 'PATCH', '/api/mail/threads/t1', { projectId: null })).body.jobName, null);

  // Search is Gmail's own.
  assert.deepEqual((await call('alice', 'GET', '/api/mail?q=permit')).body.threads.map((t) => t.id), ['t3']);
});

test('an index is private to its person; crew and other companies get nothing; disconnecting clears it', async () => {
  const { db, g, call, connect, syncAll } = await setup();
  await connect('alice');
  await syncAll('alice');
  // Pam runs jobs in the same company: she sees none of Alice's mail and cannot open or change it.
  assert.deepEqual((await call('pam', 'GET', '/api/mail')).body, { connected: false, threads: [], more: false, counts: { inbox: 0, unread: 0, drafts: 0 } });
  assert.deepEqual((await call('pam', 'GET', '/api/mail/count')).body, { unread: 0 });
  assert.equal((await call('pam', 'GET', '/api/mail/threads/t1')).status, 409);
  assert.equal((await call('pam', 'PATCH', '/api/mail/threads/t1', { action: 'trash' })).status, 404);
  for (const [method, path, body] of [['GET', '/api/mail'], ['GET', '/api/mail/count'], ['POST', '/api/mail/sync'], ['GET', '/api/mail/threads/t1'], ['PATCH', '/api/mail/threads/t1', { action: 'star' }], ['POST', '/api/mail/send', { to: ['x@example.com'], subject: 'Hi', text: 'x' }]]) {
    assert.equal((await call('carl', method, path, body)).status, 403, `${method} ${path}`);
  }
  assert.equal((await call('bob', 'GET', '/api/mail')).body.threads.length, 0);
  assert.equal((await call('bob', 'PATCH', '/api/mail/threads/t1', { action: 'trash' })).status, 404);
  assert.equal(g.changed.length, 0);
  // In the database too: the rows carry Alice's id and nobody else's query returns them.
  const owners = (await withSystem(db, (tx) => tx.query('SELECT count(DISTINCT user_id)::int AS n, count(*)::int AS total FROM mail_threads'))).rows[0];
  assert.deepEqual(owners, { n: 1, total: 4 });

  await call('alice', 'DELETE', '/api/connections/gmail');
  assert.equal((await withSystem(db, (tx) => tx.query('SELECT (SELECT count(*) FROM mail_threads)::int + (SELECT count(*) FROM mail_sync)::int AS n'))).rows[0].n, 0);
});

test('a signature is the person’s own', async () => {
  const { call } = await setup();
  assert.deepEqual((await call('alice', 'GET', '/api/mail/signature')).body, { signature: '' });
  assert.equal((await call('alice', 'PUT', '/api/connections/gmail', { signature: '  <b>G. Sample</b><br>Elite Construction  ', showOnJobs: false })).status, 204);
  assert.deepEqual((await call('alice', 'GET', '/api/mail/signature')).body, { signature: '<b>G. Sample</b><br>Elite Construction' });
  assert.equal((await call('alice', 'PUT', '/api/connections/gmail', { signature: 'x'.repeat(20001) })).status, 400);
  // Pam's is her own; crew have none.
  assert.deepEqual((await call('pam', 'GET', '/api/mail/signature')).body, { signature: '' });
  assert.equal((await call('carl', 'GET', '/api/mail/signature')).status, 403);
});

test('Metivo’s own e-mails go from the company’s chosen mailbox, and only owner or office can lend one', async () => {
  const { g, call, connect } = await setup();
  const { sent } = g;
  await connect('alice');
  await connect('pam');
  const invite = async (email) => (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email, role: 'crew' })).body;

  // Nobody has lent a mailbox and no other mailer is set up: the invitation is not e-mailed.
  assert.equal((await invite('new1@example.com')).emailed, false);
  assert.equal(sent.length, 0);

  // A project manager cannot lend hers, and is not offered the switch.
  await call('pam', 'PUT', '/api/connections/gmail', { sendForCompany: true });
  assert.ok(!(await call('pam', 'GET', '/api/connections')).body[0].options.some((o) => o.key === 'sendForCompany'));
  assert.equal((await invite('new2@example.com')).emailed, false);

  // The owner lends hers: the invitation goes out from it, as text and HTML, to that one address.
  await call('alice', 'PUT', '/api/connections/gmail', { sendForCompany: true });
  assert.equal((await invite('new3@example.com')).emailed, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^To: new3@example\.com\r\n/);
  assert.match(sent[0], /Content-Type: multipart\/alternative; boundary="metivo-[A-Za-z0-9]+"/);
  assert.match(sent[0], /Content-Type: text\/plain; charset=UTF-8/);
  assert.match(sent[0], /Content-Type: text\/html; charset=UTF-8/);
  // Another company is unaffected.
  assert.equal((await call('bob', 'POST', '/api/invitations', { mobile: '5035550100', email: 'theirs@example.com', role: 'crew' })).body.emailed, false);

  // Switching it off, or disconnecting, ends it.
  await call('alice', 'PUT', '/api/connections/gmail', { sendForCompany: false });
  assert.equal((await invite('new4@example.com')).emailed, false);
  await call('alice', 'PUT', '/api/connections/gmail', { sendForCompany: true });
  await call('alice', 'DELETE', '/api/connections/gmail');
  assert.equal((await invite('new5@example.com')).emailed, false);
  assert.equal(sent.length, 1);
});

test('a lent mailbox Google stops accepting is flagged on Settings → Gmail until a send works again', async () => {
  const { g, call, connect } = await setup();
  await connect('alice');
  await call('alice', 'PUT', '/api/connections/gmail', { sendForCompany: true });
  const invite = async (email) => (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email, role: 'crew' })).body;
  const flag = async () => (await call('alice', 'GET', '/api/connections')).body.find((c) => c.provider === 'gmail').sendFailedAt;
  g.revoked = true;
  assert.equal((await invite('a1@example.com')).emailed, false);
  assert.ok(await flag(), 'noted');
  await call('alice', 'PUT', '/api/connections/gmail', { sendForCompany: true });
  assert.ok(await flag(), 'saving the screen keeps the note');
  g.revoked = false;
  assert.equal((await invite('a2@example.com')).emailed, true);
  assert.equal(await flag(), null, 'cleared once it sends');
});

test('the full text finds the job, and files that came with it go into the job once', async () => {
  const { g, call, connect, job, other, syncAll } = await setup();
  await connect('alice');
  // Subject and preview name no job; the text does (the quoted earlier mail about UPS 6626 does not count).
  g.put('b1', [{ at: Date.UTC(2026, 11, 10, 17), labels: ['INBOX', 'UNREAD'], subject: 'Tile delivery', from: 'Supplier <s@example.com>', snippet: 'Hello',
    text: 'Hello, the tile for store 0693 ships Tuesday. Invoice attached.\n\nOn Mon, Dec 7, 2026 at 9:00 AM Alice <alice@example.com> wrote:\n> Also UPS 6626?', files: ['INV-2231.pdf'] }]);
  // Two different jobs named in the text: filed under neither.
  g.put('b2', [{ at: Date.UTC(2026, 11, 10, 16), labels: ['INBOX'], subject: 'References', from: 'x@example.com', snippet: 'Past work', text: 'We did UPS 6626 and UPS 0693.' }]);
  await syncAll('alice');
  const rows = Object.fromEntries((await call('alice', 'GET', '/api/mail?folder=all')).body.threads.map((t) => [t.id, t.projectId]));
  assert.equal(rows.b1, other.id);
  assert.equal(rows.b2, null);
  // The invoice is in UPS 0693's Files under Invoices; t1's PDF is in UPS 6626's under Other.
  const files = (await call('alice', 'GET', `/api/projects/${other.id}/files`)).body;
  const list = Array.isArray(files) ? files : files.files;
  assert.deepEqual(list.map((f) => f.fileName), ['INV-2231.pdf']);
  const labels = (await call('alice', 'GET', '/api/file-labels')).body;
  const invoices = (Array.isArray(labels) ? labels : labels.labels).find((l) => l.name === 'Invoices');
  assert.ok(JSON.stringify(list[0]).includes(invoices.id));
  const jobFiles = (await call('alice', 'GET', `/api/projects/${job.id}/files`)).body;
  assert.deepEqual((Array.isArray(jobFiles) ? jobFiles : jobFiles.files).map((f) => f.fileName), ['schedule.pdf']);

  // A new message in the conversation reads it again; the same file is not saved twice.
  g.put('b1', [
    { at: Date.UTC(2026, 11, 10, 17), labels: ['INBOX'], subject: 'Tile delivery', from: 'Supplier <s@example.com>', snippet: 'Hello', text: 'store 0693', files: ['INV-2231.pdf'] },
    { at: Date.UTC(2026, 11, 11, 17), labels: ['INBOX'], subject: 'Re: Tile delivery', from: 'Supplier <s@example.com>', snippet: 'Thanks', text: 'Thanks' },
    // The same invoice sent again in a later reply (another message, so another mail_ref): still one file.
    { at: Date.UTC(2026, 11, 12, 17), labels: ['INBOX'], subject: 'Re: Tile delivery', from: 'Supplier <s@example.com>', snippet: 'Again', text: 'Resending', files: ['INV-2231.pdf'] }]);
  await syncAll('alice');
  const again = (await call('alice', 'GET', `/api/projects/${other.id}/files`)).body;
  assert.equal((Array.isArray(again) ? again : again.files).length, 1);

  // Filed by hand: its files go into that job at the next sync, and the reading never changes a person's choice.
  await call('alice', 'PATCH', '/api/mail/threads/b2', { projectId: job.id });
  g.put('b2', [{ at: Date.UTC(2026, 11, 10, 16), labels: ['INBOX'], subject: 'References', from: 'x@example.com', snippet: 'Past work', text: 'Only UPS 0693 now.', files: ['photo-sheet.pdf'] }]);
  await syncAll('alice');
  assert.equal((await call('alice', 'GET', '/api/mail?folder=all')).body.threads.find((t) => t.id === 'b2').projectId, job.id);
  const now = (await call('alice', 'GET', `/api/projects/${job.id}/files`)).body;
  assert.deepEqual((Array.isArray(now) ? now : now.files).map((f) => f.fileName).sort(), ['photo-sheet.pdf', 'schedule.pdf']);
});

test('the AI helper writes from what the e-mail needs, and only for people with Mail', async () => {
  const asked = [];
  const fakeApi = async (url, init) => {
    asked.push(JSON.parse(init.body));
    const text = JSON.stringify({ subject: 'Permit status', body: 'Hello Eddie,\n\nCould you send the permit status?\n\n\n\nThank you,' });
    return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { call, connect, syncAll } = await setup({ reader: createReader({ ANTHROPIC_API_KEY: 'test-key' }, fakeApi) });
  await connect('alice');
  await syncAll('alice');
  const wrote = await call('alice', 'POST', '/api/mail/assist', { mode: 'write', instruction: 'ask for the permit status', to: 'eddie@example.com', subject: '' });
  assert.equal(wrote.status, 200);
  assert.deepEqual(wrote.body, { subject: 'Permit status', body: 'Hello Eddie,\n\nCould you send the permit status?\n\nThank you,' });
  const first = asked[0];
  assert.equal(first.model, 'claude-opus-5-5');
  assert.match(first.system, /Alpha Builders/);
  assert.match(first.system, /never write a name/);
  const prompt = first.messages[0].content.map((c) => c.text ?? '').join('');
  assert.match(prompt, /ask for the permit status/);
  assert.match(prompt, /To: eddie@example\.com/);
  assert.equal(first.messages[0].content.some((c) => c.type === 'image' || c.type === 'document'), false, 'words only');
  // A reply carries the conversation; reworking needs words to rework; quoted mail in the draft is cut.
  await call('alice', 'POST', '/api/mail/assist', { mode: 'improve', draft: 'pls send permit\n\nOn Mon, Dec 7, 2026 at 9:00 AM Eddie <eddie@example.com> wrote:\n> secret old text', threadId: 't1' });
  const second = asked[1].messages[0].content.map((c) => c.text ?? '').join('');
  assert.match(second, /Perfect, thank you/);
  assert.match(second, /pls send permit/);
  assert.doesNotMatch(second, /secret old text/);
  assert.equal((await call('alice', 'POST', '/api/mail/assist', { mode: 'shorter', draft: '' })).status, 400);
  assert.equal((await call('alice', 'POST', '/api/mail/assist', { mode: 'nonsense', draft: 'x' })).status, 400);
  assert.equal((await call('carl', 'POST', '/api/mail/assist', { mode: 'write', instruction: 'x' })).status, 403);
  assert.equal(asked.length, 2);
});

test('Find dates in my email: reads the person\'s own scheduling mail, checks each date, and marks ones already added', async () => {
  const asked = [];
  const ahead = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const fakeApi = async (url, init) => {
    asked.push(JSON.parse(init.body));
    const text = JSON.stringify({ items: [
      { mail: 'm1', title: 'Fixtures delivery', date: ahead(16), time: '', job: 'j2', quote: 'fixtures Jan 7' },
      { mail: 'm1', title: 'Fixtures delivery', date: ahead(16), time: '', job: 'j2', quote: 'again' },
      { mail: 'm9', title: 'Made up', date: ahead(3), time: '', job: '', quote: '' },
      { mail: 'm1', title: 'Bad day', date: '2027-02-31', time: '', job: '', quote: '' },
      { mail: 'm1', title: 'Long ago', date: '2020-01-01', time: '', job: '', quote: '' },
      { mail: 'm1', title: 'Floor walk', date: ahead(5), time: '09:30', job: 'j99', quote: 'walk at 9:30' },
    ] });
    return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { call, connect, syncAll, job } = await setup({ reader: createReader({ ANTHROPIC_API_KEY: 'test-key' }, fakeApi) });
  // Without Gmail connected it says so, and nothing is read.
  assert.equal((await call('alice', 'POST', '/api/calendar/find-in-mail', {})).status, 409);
  await connect('alice');
  await syncAll('alice');
  const found = await call('alice', 'POST', '/api/calendar/find-in-mail', {});
  assert.equal(found.status, 200);
  // Only the scheduling conversation was read (not Lunch, the permit notice or the draft), its own words only.
  assert.equal(found.body.scanned, 1);
  const prompt = asked[0].messages[0].content.map((c) => c.text ?? '').join('');
  assert.match(prompt, /UPS 6626 floor schedule/);
  assert.match(prompt, /UPS 6626/);
  assert.doesNotMatch(prompt, /Lunch|Noon/);
  // A made-up e-mail, an impossible day, a past date and a repeat are dropped; an unknown job falls back to the
  // job the conversation is filed under.
  assert.deepEqual(found.body.suggestions.map((x) => [x.title, x.date, x.time, x.projectId, x.added]), [
    ['Floor walk', ahead(5), '09:30', job.id, false],
    ['Fixtures delivery', ahead(16), null, job.id, false],
  ]);
  // Once added, a second look marks it Added.
  await call('alice', 'POST', '/api/calendar/events', { title: 'Fixtures delivery', startsOn: ahead(16), endsOn: ahead(16), allDay: true, visibility: 'company', projectId: job.id, reminders: [] });
  const again = await call('alice', 'POST', '/api/calendar/find-in-mail', {});
  assert.deepEqual(again.body.suggestions.map((x) => [x.title, x.added]), [['Floor walk', false], ['Fixtures delivery', true]]);
  // Crew cannot use it; another person has no mailbox of their own connected.
  assert.equal((await call('carl', 'POST', '/api/calendar/find-in-mail', {})).status, 403);
  assert.equal((await call('pam', 'POST', '/api/calendar/find-in-mail', {})).status, 409);
});

test('address suggestions come from the company\'s people and the person\'s own mail', async () => {
  const { call, connect, syncAll } = await setup();
  await connect('alice');
  await syncAll('alice');
  await call('alice', 'POST', '/api/clients', { name: 'Eddington Retail', email: 'ap@eddington.example.com' });
  const ed = (await call('alice', 'GET', '/api/mail/contacts?q=ed')).body.contacts;
  assert.deepEqual(ed.map((c) => [c.email, c.from]), [['ap@eddington.example.com', 'Client'], ['eddie@example.com', 'Mail']]);
  assert.equal(ed[0].name, 'Eddington Retail');
  assert.deepEqual((await call('alice', 'GET', '/api/mail/contacts?q=')).body.contacts, []);
  // Another company sees neither alice's client nor her mail.
  assert.deepEqual((await call('bob', 'GET', '/api/mail/contacts?q=ed')).body.contacts, []);
  assert.equal((await call('carl', 'GET', '/api/mail/contacts?q=ed')).status, 403);
});
