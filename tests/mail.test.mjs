// E-mail inside Metivo (src/services/mail.js): conversations are read from and sent with the
// signed-in person's own Gmail, only those that belong to the job, coordinator or client on
// screen, as plain text, never across people or companies, and never without a connection.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createConnectors } from '../src/services/connections.js';
import { withSystem } from '../src/db/tenant.js';

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const b64url = (text) => Buffer.from(text, 'utf8').toString('base64url');
const msg = (id, when, labels, headers, parts) => ({ id, threadId: 'x', internalDate: String(when), labelIds: labels, payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })), parts } });

async function setup() {
  const asked = [];
  const sentRaw = [];
  const drafts = [];
  const threads = {
    t1: { id: 't1', messages: [
      msg('m1', Date.UTC(2026, 11, 3, 17), ['INBOX'], { Subject: 'UPS 6626 floor schedule', From: 'Eddie Sample <eddie@example.com>', To: 'alice@example.com', 'Message-ID': '<one@example.com>' }, [{ mimeType: 'text/plain', body: { data: b64url('Can you confirm the floor date?') } }]),
      msg('m2', Date.UTC(2026, 11, 4, 16), ['INBOX'], { Subject: 'Re: UPS 6626 floor schedule', From: 'Eddie Sample <eddie@example.com>', To: 'alice@example.com', 'Message-ID': '<two@example.com>', References: '<one@example.com>' }, [
        { mimeType: 'text/html', body: { data: b64url('<p>Thanks<script>alert(1)</script></p><p>Copy the <b>owner</b> &amp; me</p>') } },
        { mimeType: 'application/pdf', filename: 'schedule-rev2.pdf', body: { attachmentId: 'a1' } },
      ]),
    ] },
    t2: { id: 't2', messages: [msg('m3', Date.UTC(2026, 11, 2, 18), ['SENT'], { Subject: 'Lunch', From: 'alice@example.com', To: 'someone-else@example.com' }, [{ mimeType: 'text/plain', body: { data: b64url('Private') } }])] },
  };
  const fakeGoogle = async (url, init) => {
    const u = String(url);
    asked.push(u);
    if (u.includes('/drafts')) {
      const method = init?.method ?? 'GET';
      if (method === 'GET') return new Response(JSON.stringify({ drafts: [{ id: 'd9', message: { id: 'm4' } }] }), { status: 200 });
      drafts.push([method, u.split('/drafts')[1], init?.body ? JSON.parse(init.body) : null]);
      return new Response(JSON.stringify({ id: 'd1', message: { id: 'dm1', threadId: 'dt1' } }), { status: 200 });
    }
    if (u.includes('/attachments/')) return u.includes('/attachments/a1') ? new Response(JSON.stringify({ data: b64url('%PDF-1.4 schedule') }), { status: 200 }) : new Response('{}', { status: 404 });
    if (u.includes('/messages/send')) { sentRaw.push(JSON.parse(init.body)); return new Response(JSON.stringify({ id: 'new1', threadId: JSON.parse(init.body).threadId ?? 'tnew' }), { status: 200 }); }
    if (u.includes('/threads?')) return new Response(JSON.stringify({ threads: [{ id: 't1' }] }), { status: 200 });
    if (u.includes('/threads/')) { const t = threads[u.split('/threads/')[1].split('?')[0]]; return new Response(JSON.stringify(t ?? {}), { status: t ? 200 : 404 }); }
    if (u.includes('userinfo')) return new Response(JSON.stringify({ email: 'alice@example.com' }), { status: 200 });
    return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send' }), { status: 200 });
  };
  const db = await freshDb();
  const connectors = createConnectors({ CONNECTIONS_KEY: KEY, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, fakeGoogle);
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { connectors });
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
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', coordinatorName: 'Eddie Sample', clientName: 'Sample Client', clientEmail: 'owner@example.com' })).body;
  await call('alice', 'PATCH', `/api/coordinators/${job.coordinatorId}`, { email: 'Eddie@Example.com' });
  return { db, call, connect, job, asked, sentRaw, drafts };
}

test('conversations are listed from the person’s own Gmail and tied to jobs', async () => {
  const { call, connect, job, asked } = await setup();
  const pc = `/api/coordinators/${job.coordinatorId}/mail`;
  // Not connected yet: nothing is asked of Google.
  assert.deepEqual((await call('alice', 'GET', pc)).body, { connected: false, to: ['eddie@example.com'], threads: [] });
  assert.equal(asked.length, 0);

  const url = await connect('alice');
  assert.match(url.searchParams.get('scope'), /gmail\.readonly/);
  assert.match(url.searchParams.get('scope'), /gmail\.send/);
  // The full-mailbox permission, which could delete mail for good, is never asked for.
  assert.doesNotMatch(url.searchParams.get('scope'), /gmail\.(insert|settings)|mail\.google\.com/);

  const got = (await call('alice', 'GET', pc)).body;
  assert.deepEqual(got, { connected: true, to: ['eddie@example.com'], threads: [{ id: 't1', subject: 'UPS 6626 floor schedule', from: 'Eddie Sample', sent: false, on: '2026-12-04', count: 2, projectId: job.id, jobName: 'UPS 6626' }] });
  const q = () => new URL(asked.filter((u) => u.includes('/threads?')).pop()).searchParams.get('q');
  assert.equal(q(), '{from:eddie@example.com to:eddie@example.com cc:eddie@example.com}');
  // The list asks for headers only.
  assert.ok(asked.filter((u) => u.includes('/threads/')).every((u) => u.includes('format=metadata')));

  // A client searches its addresses; a job searches its client's people across the client's jobs, or its name in the subject.
  assert.equal((await call('alice', 'GET', `/api/clients/${job.clientId}/mail`)).body.connected, true);
  assert.match(q(), /from:owner@example\.com/);
  const onJob = (await call('alice', 'GET', `/api/projects/${job.id}/mail`)).body;
  assert.equal(q(), '{from:owner@example.com to:owner@example.com cc:owner@example.com from:eddie@example.com to:eddie@example.com cc:eddie@example.com subject:"UPS 6626"}');
  assert.deepEqual(onJob.to, ['eddie@example.com']);
});

test('a conversation opens as plain text, and only where it belongs', async () => {
  const { call, connect, job } = await setup();
  await connect('alice');
  const pc = `/api/coordinators/${job.coordinatorId}/mail`;
  const got = (await call('alice', 'GET', `${pc}/t1`)).body;
  assert.equal(got.subject, 'UPS 6626 floor schedule');
  assert.deepEqual(got.replyTo, ['eddie@example.com']);
  assert.deepEqual(got.messages.map((m) => [m.from, m.sent, m.at, m.attachments]), [['Eddie Sample', false, '2026-12-03T17:00:00.000Z', []], ['Eddie Sample', false, '2026-12-04T16:00:00.000Z', ['schedule-rev2.pdf']]]);
  assert.equal(got.messages[0].text, 'Can you confirm the floor date?');
  // HTML is reduced to its words: no tags, no script.
  assert.equal(got.messages[1].text, 'Thanks\nCopy the owner & me');
  // The same conversation through the job (its subject names the job).
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/mail/t1`)).status, 200);
  // A conversation with nobody on this profile, or not about this job, is not found here.
  assert.equal((await call('alice', 'GET', `${pc}/t2`)).status, 404);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/mail/t2`)).status, 404);
  assert.equal((await call('alice', 'GET', `/api/clients/${job.clientId}/mail/t1`)).status, 404);
  assert.equal((await call('alice', 'GET', `${pc}/nope`)).status, 404);
  assert.equal((await call('alice', 'GET', `${pc}/..%2Fprofile`)).status, 404);
});

test('sending: checked addresses, one-line subject, replies stay in the conversation, and it is logged', async () => {
  const { db, call, connect, job, sentRaw } = await setup();
  await connect('alice');
  const pc = `/api/coordinators/${job.coordinatorId}/mail`;
  const decode = (raw) => Buffer.from(raw, 'base64url').toString('utf8');

  for (const bad of [
    { to: [], subject: 'Hi', text: 'x' },
    { to: ['not an address'], subject: 'Hi', text: 'x' },
    { to: ['eddie@example.com', 'x@example.com\r\nBcc: boss@example.com'], subject: 'Hi', text: 'x' },
    { to: ['eddie@example.com'], subject: '', text: 'x' },
    { to: ['eddie@example.com'], subject: 'Hi', text: '  ' },
    { to: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`), subject: 'Hi', text: 'x' },
  ]) assert.equal((await call('alice', 'POST', pc, bad)).status, 400);
  assert.equal(sentRaw.length, 0);

  // A new message. A line break typed into the subject cannot add a header.
  const made = await call('alice', 'POST', pc, { to: 'eddie@example.com', cc: ['owner@example.com'], subject: 'UPS 6626 update\r\nBcc: boss@example.com', text: 'Floor is set for Jan 7.' });
  assert.equal(made.status, 200);
  assert.equal(made.body.threadId, 'tnew');
  const first = decode(sentRaw[0].raw);
  assert.match(first, /^To: eddie@example\.com\r\nCc: owner@example\.com\r\nSubject: =\?UTF-8\?B\?/);
  assert.doesNotMatch(first.split('\r\n\r\n')[0], /^Bcc:/m);
  assert.equal(Buffer.from(first.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8'), 'Floor is set for Jan 7.');
  assert.equal(sentRaw[0].threadId, undefined);

  // A reply joins the conversation and names the message it answers.
  assert.equal((await call('alice', 'POST', pc, { to: ['eddie@example.com'], subject: 'Re: UPS 6626 floor schedule', text: 'Will do.', threadId: 't1' })).status, 200);
  assert.equal(sentRaw[1].threadId, 't1');
  assert.match(decode(sentRaw[1].raw), /In-Reply-To: <two@example\.com>\r\nReferences: <one@example\.com> <two@example\.com>/);
  // Not a conversation of this profile: nothing is sent.
  assert.equal((await call('alice', 'POST', pc, { to: ['eddie@example.com'], subject: 'Re: Lunch', text: 'x', threadId: 't2' })).status, 404);
  assert.equal(sentRaw.length, 2);

  // Each send is in the audit log, without the text.
  const log = (await withSystem(db, (tx) => tx.query(`SELECT target, detail FROM audit_log WHERE action = 'mail.sent' ORDER BY created_at`))).rows;
  assert.deepEqual(log.map((r) => [r.target, r.detail.recipients, r.detail.reply]), [['UPS 6626 update Bcc: boss@example.com', 2, false], ['Re: UPS 6626 floor schedule', 1, true]]);
  assert.ok(!JSON.stringify(log).includes('Jan 7'));
});

test('a mailbox is personal, and crew and other companies get nothing', async () => {
  const { call, connect, job, asked, sentRaw } = await setup();
  await connect('alice');
  asked.length = 0;
  const pc = `/api/coordinators/${job.coordinatorId}/mail`;
  // Pam runs jobs in the same company but has not connected her own Gmail: Alice's is not used.
  assert.equal((await call('pam', 'GET', pc)).body.connected, false);
  assert.equal((await call('pam', 'GET', `${pc}/t1`)).status, 409);
  assert.equal((await call('pam', 'POST', pc, { to: ['eddie@example.com'], subject: 'Hi', text: 'x' })).status, 409);
  for (const path of [pc, `${pc}/t1`, `/api/clients/${job.clientId}/mail`, `/api/projects/${job.id}/mail`]) {
    assert.equal((await call('carl', 'GET', path)).status, 403);
    assert.equal((await call('bob', 'GET', path)).status, 404);
  }
  assert.equal((await call('carl', 'POST', pc, { to: ['eddie@example.com'], subject: 'Hi', text: 'x' })).status, 403);
  assert.equal((await call('bob', 'POST', pc, { to: ['eddie@example.com'], subject: 'Hi', text: 'x' })).status, 404);
  assert.equal(asked.length, 0);
  assert.equal(sentRaw.length, 0);
});

test('an address that is not a plain address is never searched for', async () => {
  const { call, connect, job, asked } = await setup();
  await connect('alice');
  await call('alice', 'PATCH', `/api/coordinators/${job.coordinatorId}`, { email: 'x@example.com} in:anywhere {from:boss@example.com' });
  asked.length = 0;
  assert.deepEqual((await call('alice', 'GET', `/api/coordinators/${job.coordinatorId}/mail`)).body, { connected: true, to: [], threads: [] });
  assert.ok(!asked.some((u) => u.includes('/threads')));
});

test('formatted messages are cleaned and framed; files are downloads unless pictures or PDFs', async () => {
  const { call, connect, job } = await setup();
  await connect('alice');
  const base = `/api/coordinators/${job.coordinatorId}/mail/t1/messages`;
  const read = (await call('alice', 'GET', `/api/coordinators/${job.coordinatorId}/mail/t1`)).body;
  assert.deepEqual(read.messages.map((m) => [m.id, m.formatted, m.files]), [['m1', false, []], ['m2', true, [{ index: 0, name: 'schedule-rev2.pdf', mime: 'application/pdf', size: 0 }]]]);

  const page = await call('alice', 'GET', `${base}/m2/html`);
  assert.equal(page.status, 200);
  const csp = page.headers.get('content-security-policy');
  // Scripts cannot run, nothing loads but the message's own pictures, and it cannot be framed elsewhere.
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox;/);
  assert.doesNotMatch(csp, /allow-scripts|allow-forms|script-src/);
  assert.doesNotMatch(csp, /https:(?!\/\/)/);
  assert.match((await call('alice', 'GET', `${base}/m2/html?images=1`)).headers.get('content-security-policy'), /img-src data: \S+\/files\/ https:;/);
  assert.doesNotMatch(page.body, /<script|alert\(1\)/);
  assert.match(page.body, /<p>Copy the <b>owner<\/b> &amp; me<\/p>/);
  // A plain-text message has no page; another profile's or company's message is not found.
  assert.equal((await call('alice', 'GET', `${base}/m1/html`)).status, 404);
  assert.equal((await call('alice', 'GET', `/api/clients/${job.clientId}/mail/t1/messages/m2/html`)).status, 404);
  assert.equal((await call('bob', 'GET', `${base}/m2/html`)).status, 404);
  assert.equal((await call('carl', 'GET', `${base}/m2/html`)).status, 403);

  const file = await call('alice', 'GET', `${base}/m2/files/0`);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.equal(file.headers.get('content-disposition'), 'inline; filename="schedule-rev2.pdf"');
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(file.body, '%PDF-1.4 schedule');
  for (const bad of ['1', 'x', '0/../..', '-1']) assert.equal((await call('alice', 'GET', `${base}/m2/files/${bad}`)).status, 404, bad);
  assert.equal((await call('bob', 'GET', `${base}/m2/files/0`)).status, 404);
  assert.equal((await call('carl', 'GET', `${base}/m2/files/0`)).status, 403);
});

test('cleanHtml removes what could act, keeps what formats', async () => {
  const { cleanHtml } = await import('../src/services/mail.js');
  const out = cleanHtml(`<html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"><style>b{color:red}</style></head>
    <body onload="x()"><p style="color:blue" onclick="steal()">Hi <b>there</b></p><a href="https://example.com" target="_top">link</a><a href="javascript:alert(1)">bad</a>
    <img src="cid:pic1"><img src="cid:unknown"><img src="https://tracker.example/p.gif"><form action="https://evil.example"><input name="q"></form>
    <iframe src="https://evil.example"></iframe><object data="x"></object><svg><script>alert(2)</script></svg><!-- <script>alert(3)</script> --></body></html>`, (cid) => (cid === 'pic1' ? '/files/3' : null));
  const body = out.split('<body>')[1];
  assert.doesNotMatch(body, /<script|<iframe|<object|<form|<input|<meta|<base|<svg|onload|onclick|javascript:|alert\(|_top/i);
  assert.match(body, /<p style="color:blue">Hi <b>there<\/b><\/p>/);
  assert.match(body, /<style>b\{color:red\}<\/style>/);
  assert.match(body, /<a target="_blank" rel="noopener noreferrer" href="https:\/\/example\.com">link<\/a>/);
  assert.match(body, /<img src="\/files\/3"><img>/);
  // A picture from the internet stays in the HTML; whether it loads is decided by the frame's headers.
  assert.match(body, /tracker\.example/);
});

test('a message is shown in Tectura\'s reading style, with mail programs\' empty paragraphs taken out', async () => {
  const { cleanHtml, tidyGaps } = await import('../src/services/mail.js');
  // Outlook's blank lines: empty paragraphs (with <o:p>), several in a row, at the start and the end.
  assert.equal(tidyGaps('<p class=MsoNormal><o:p>&nbsp;</o:p></p><p>Hello,</p><p class=MsoNormal><o:p>&nbsp;</o:p></p><p>&nbsp;</p><div><br></div><p>Line<br>two</p><p>&nbsp;</p>'), '<p>Hello,</p><p></p><p>Line<br>two</p>');
  const out = cleanHtml('<p style="font-family:Calibri;background:yellow"><b>Bid form</b></p>');
  assert.match(out, /<div class="tectura-mail"><p style="font-family:Calibri;background:yellow"><b>Bid form<\/b><\/p><\/div>/, 'the sender\'s own emphasis stays');
  assert.match(out, /font-family:inherit!important/, 'Tectura\'s typeface over the mail program\'s');
  assert.match(out, /\.tectura-mail\{max-width:720px\}/, 'a readable line length');
});

test('a formatted message is allow-listed before it is sent; a signature before it is kept', async () => {
  const { call, connect, job, sentRaw } = await setup();
  await connect('alice');
  const { safeHtml } = await import('../src/services/mail.js');
  assert.equal(safeHtml('<div style="color:red" onclick="x()"><b>ATTN</b> <a href="mailto:a@b.com" target=_top>a</a><a href="javascript:1">x</a><script>alert(1)</script><img src="http://x/y.png" onerror="z"><font color="#ff0000">hi</font> 1 < 2 <span style="background:url(x)">u</span><iframe src=x></iframe></div>'),
    '<div style="color:red"><b>ATTN</b> <a href="mailto:a@b.com" target="_blank" rel="noopener noreferrer">a</a><a target="_blank" rel="noopener noreferrer">x</a><img><font color="#ff0000">hi</font> 1 &lt; 2 <span>u</span></div>');

  const pc = `/api/coordinators/${job.coordinatorId}/mail`;
  assert.equal((await call('alice', 'POST', pc, { to: ['eddie@example.com'], subject: 'Hi', text: 'Bold news', html: '<b>Bold</b> news<script>steal()</script><img src=x onerror=steal()>' })).status, 200);
  const raw = Buffer.from(sentRaw[0].raw, 'base64url').toString('utf8');
  assert.match(raw, /Content-Type: multipart\/alternative/);
  const htmlPart = Buffer.from(raw.split('Content-Type: text/html; charset=UTF-8')[1].split('\r\n\r\n')[1].split('\r\n--')[0].replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.equal(htmlPart, '<b>Bold</b> news<img>');

  await call('alice', 'PUT', '/api/connections/gmail', { signature: '<div><b style="color:#f00">ATTN</b><script>x()</script></div><a href="javascript:alert(1)" onclick="y()">Elite</a>' });
  assert.equal((await call('alice', 'GET', '/api/mail/signature')).body.signature, '<div><b style="color:#f00">ATTN</b></div><a target="_blank" rel="noopener noreferrer">Elite</a>');
  // The page the screens write in can run nothing.
  const editor = await call('alice', 'GET', '/api/mail/editor');
  assert.match(editor.headers.get('content-security-policy'), /default-src 'none'.*sandbox allow-same-origin;/);
  assert.doesNotMatch(editor.headers.get('content-security-policy'), /allow-scripts|script-src/);
  assert.equal((await call('carl', 'GET', '/api/mail/editor')).status, 403);
});

test('files, Bcc, forwarding, reply all and drafts', async () => {
  const { db, call, connect, job, sentRaw, drafts } = await setup();
  await connect('alice');
  const pc = `/api/coordinators/${job.coordinatorId}/mail`;
  const decode = (raw) => Buffer.from(raw, 'base64url').toString('utf8');
  const pdf = Buffer.from('%PDF-1.4 plans').toString('base64');

  // Files and Bcc travel with the message; the file name cannot break out of its header.
  assert.equal((await call('alice', 'POST', pc, { to: ['eddie@example.com'], bcc: 'boss@example.com', subject: 'Plans', text: 'Attached.', files: [{ name: 'plans "v2"\r\nX-Evil: 1.pdf', mime: 'application/pdf', base64: pdf }] })).status, 200);
  const first = decode(sentRaw[0].raw);
  assert.match(first, /^To: eddie@example\.com\r\nBcc: boss@example\.com\r\nSubject: /);
  assert.match(first, /Content-Type: multipart\/mixed; boundary="metivo-/);
  assert.match(first, /Content-Type: application\/pdf; name="=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?="\r\nContent-Disposition: attachment; filename="=\?UTF-8\?B\?/);
  assert.doesNotMatch(first, /^X-Evil/m);
  assert.ok(first.includes(pdf));
  // Bad files and too many recipients are refused before anything is sent.
  for (const bad of [{ files: [{ name: 'x.pdf', base64: 'not base64!' }] }, { files: [{ name: '', base64: pdf }] }, { files: Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.pdf`, base64: pdf })) }, { bcc: ['not an address'] }]) {
    assert.equal((await call('alice', 'POST', pc, { to: ['eddie@example.com'], subject: 'Hi', text: 'x', ...bad })).status, 400);
  }
  assert.equal(sentRaw.length, 1);

  // Forwarding sends the message's files along, and only from a conversation of this screen.
  assert.equal((await call('alice', 'POST', pc, { to: ['owner@example.com'], subject: 'Fwd: UPS 6626 floor schedule', text: 'FYI', forward: { threadId: 't1', messageId: 'm2' } })).status, 200);
  const fwd = decode(sentRaw[1].raw);
  assert.match(fwd, /Content-Type: application\/pdf; name=/);
  assert.ok(fwd.includes(Buffer.from('%PDF-1.4 schedule').toString('base64')));
  assert.equal(sentRaw[1].threadId, undefined);
  assert.equal((await call('alice', 'POST', pc, { to: ['owner@example.com'], subject: 'Fwd', text: 'FYI', forward: { threadId: 't2', messageId: 'm3' } })).status, 404);

  // Reply all offers everyone else on the last message, never this mailbox itself.
  const read = (await call('alice', 'GET', `${pc}/t1`)).body;
  assert.deepEqual([read.replyTo, read.replyAllCc], [['eddie@example.com'], []]);

  // A draft may be unfinished; saving again updates it; sending from it removes it.
  const made = (await call('alice', 'POST', '/api/mail/drafts', { subject: '', text: '' })).body;
  assert.deepEqual(made, { draftId: 'd1', threadId: 'dt1' });
  assert.equal((await call('alice', 'POST', '/api/mail/drafts', { to: 'eddie@example.com', subject: 'Later', text: 'Half', draftId: 'd1' })).status, 200);
  assert.deepEqual(drafts.map((d) => [d[0], d[1]]), [['POST', ''], ['PUT', '/d1']]);
  assert.match(decode(drafts[1][2].message.raw), /^To: eddie@example\.com\r\nSubject: /);
  assert.equal((await call('alice', 'POST', '/api/mail/drafts', { to: 'nope', subject: 'x' })).status, 400);
  assert.equal(sentRaw.length, 2);
  assert.equal((await call('alice', 'POST', '/api/mail/send', { to: 'eddie@example.com', subject: 'Later', text: 'Done', draftId: 'd1' })).status, 200);
  assert.deepEqual(drafts[2].slice(0, 2), ['DELETE', '/d1']);
  // Drafts are personal too.
  assert.equal((await call('pam', 'POST', '/api/mail/drafts', { subject: 'x' })).status, 409);
  assert.equal((await call('carl', 'POST', '/api/mail/drafts', { subject: 'x' })).status, 403);

  // The audit log counts files, never names them.
  const log = (await withSystem(db, (tx) => tx.query(`SELECT detail FROM audit_log WHERE action = 'mail.sent' ORDER BY created_at`))).rows;
  assert.deepEqual(log.map((r) => [r.detail.recipients, r.detail.files]), [[2, 1], [1, 1], [1, 0]]);
});

test('a member set to disabled loses their Gmail connection and mail index; others keep theirs', async () => {
  const { db, call, connect, asked } = await setup();
  await connect('pam');
  await connect('alice');
  const pam = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'pam@example.com');
  const gmailOf = (email) => withSystem(db, async (tx) => (await tx.query(
    "SELECT c.connected_at IS NOT NULL AS on FROM connections c JOIN users u ON u.id = c.user_id WHERE c.provider = 'gmail' AND u.email = $1", [email])).rows[0]?.on ?? false);
  assert.equal(await gmailOf('pam@example.com'), true);
  asked.length = 0;
  assert.equal((await call('alice', 'PATCH', `/api/members/${pam.id}`, { status: 'disabled' })).status, 200);
  assert.equal(await gmailOf('pam@example.com'), false, 'the disabled member’s mailbox is no longer reachable');
  assert.equal(await gmailOf('alice@example.com'), true);
  assert.ok(asked.some((u) => u.includes('revoke')), 'Google is asked to cancel the permission too');
  const audit = await withSystem(db, async (tx) => (await tx.query("SELECT target FROM audit_log WHERE action = 'connection.disconnected'")).rows.map((r) => r.target));
  assert.deepEqual(audit, ['Gmail (member deactivated)']);
  // Saving the same status again finds nothing more to drop.
  assert.equal((await call('alice', 'PATCH', `/api/members/${pam.id}`, { status: 'disabled' })).status, 200);
});

test("a job's E-mail tab keeps its own mail and the client's general mail, not the client's other jobs'", async () => {
  const { call, connect, job } = await setup();
  await connect('alice');
  const other = (await call('alice', 'POST', '/api/projects', { name: 'UPS 7001', clientName: 'Sample Client' })).body;
  assert.equal(other.clientId, job.clientId, 'same client');
  const ids = async (id) => (await call('alice', 'GET', `/api/projects/${id}/mail`)).body.threads.map((t) => t.id);
  assert.deepEqual(await ids(job.id), ['t1'], 'the 6626 mail on the 6626 job');
  assert.deepEqual(await ids(other.id), [], 'not on the client\'s other job');
});
