// RFIs (0059; src/services/rfis.js): numbered per job, entered by the company or asked by a sub on their private
// link, answered by the company or by the engineer on a private link of theirs (accepted before the sub sees it),
// with cost and schedule impact and a change order on the sub's subcontract. projects.edit only, one company only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

async function setup() {
  const db = await freshDb();
  const mail = [];
  const mailer = { send: async (m) => { mail.push(m); return true; } };
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { mailer });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  mail.length = 0;
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Chino Retail TI' })).body;
  const sub = (await call('alice', 'POST', '/api/subs', { name: 'Bright Electric Inc', trades: ['Electrical'], email: 'bright@subs.example' })).body;
  const client = async (method, path, body) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (res.headers.get('content-type') ?? '').includes('json') ? await res.json() : null };
  };
  // A job file, uploaded as the screens do (raw bytes, name in the query).
  const upload = async (name) => {
    const label = (await call('alice', 'GET', '/api/file-labels')).body[0].id;
    const res = await app.request(`/api/projects/${job.id}/files?labels=${label}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-test-user': 'alice', 'content-type': 'application/pdf' }, body: new TextEncoder().encode('%PDF-1.4 plan') });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  };
  return { db, call, client, job, sub, mail, upload };
}

test('RFIs are numbered per job, checked, and only for people who run jobs in this company', async () => {
  const { call, job } = await setup();
  const one = await call('pam', 'POST', `/api/projects/${job.id}/rfis`, { subject: 'Ceiling height at break room', question: 'Plans show 9\' but RCP shows 10\'. Which?', sheet: 'A3.1', dueOn: '2026-12-15', fromName: 'Field' });
  assert.equal(one.status, 200);
  assert.deepEqual([one.body.label, one.body.status, one.body.waitingOn, one.body.fromName, one.body.dueOn], ['RFI-001', 'open', 'us', 'Field', '2026-12-15']);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/rfis`, { subject: 'Door hardware', question: 'Which set at D104?' })).body.label, 'RFI-002');
  const other = (await call('alice', 'POST', '/api/projects', { name: 'Other job' })).body;
  assert.equal((await call('alice', 'POST', `/api/projects/${other.id}/rfis`, { subject: 'X', question: 'Y' })).body.label, 'RFI-001', 'numbers start again on each job');
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/rfis`, { subject: '', question: 'Y' })).status, 400);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/rfis`, { subject: 'X', question: 'Y', dueOn: 'soon' })).status, 400);
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/rfis`)).status, 403, 'crew do not see RFIs');
  assert.equal((await call('carl', 'POST', `/api/projects/${job.id}/rfis`, { subject: 'X', question: 'Y' })).status, 403);
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/rfis`)).body?.rfis?.length ?? 0, 0, 'another company sees none');
  assert.equal((await call('bob', 'PATCH', `/api/rfis/${one.body.id}`, { status: 'closed' })).status, 404);
  const list = (await call('pam', 'GET', `/api/projects/${job.id}/rfis`)).body;
  assert.deepEqual(list.rfis.map((r) => r.label), ['RFI-002', 'RFI-001']);
  assert.equal(list.links, null, 'a PM without money rights does not get the subs\' links');
  // Close and reopen; delete.
  assert.equal((await call('pam', 'PATCH', `/api/rfis/${one.body.id}`, { status: 'closed' })).body.status, 'closed');
  assert.equal((await call('pam', 'PATCH', `/api/rfis/${one.body.id}`, { status: 'open', costImpact: true })).body.costImpact, true);
  assert.equal((await call('pam', 'DELETE', `/api/rfis/${one.body.id}`)).status, 204);
});

test('the company answers an RFI from a sub: it closes, the sub is told, and a cost impact becomes a change order', async () => {
  const { call, job, sub, mail } = await setup();
  const r = (await call('alice', 'POST', `/api/projects/${job.id}/rfis`, { subject: 'Panel location', question: 'Move panel B to the east wall?', subId: sub.id })).body;
  assert.equal(r.fromName, 'Bright Electric Inc');
  const done = await call('pam', 'POST', `/api/rfis/${r.id}/answer`, { answer: 'Yes, east wall per the owner.', costImpact: true });
  assert.deepEqual([done.body.status, done.body.answer, done.body.answeredBy, done.body.costImpact, done.body.emailed], ['closed', 'Yes, east wall per the owner.', 'pam', true, true]);
  assert.equal(mail.at(-1).to, 'bright@subs.example');
  assert.match(mail.at(-1).subject, /^Answered: RFI-001 Panel location/);
  assert.match(mail.at(-1).text, /east wall per the owner/);
  // Awarded subcontract on this job: the RFI offers it for a change order (money people only).
  const p = (await call('alice', 'POST', `/api/projects/${job.id}/bid-packages`, { trade: 'Electrical', scope: ['All'] })).body;
  const inv = (await call('alice', 'POST', `/api/bid-packages/${p.id}/invites`, { subIds: [sub.id] })).body.invites[0];
  await call('alice', 'PUT', `/api/bid-invites/${inv.inviteId}`, { prices: { k1: 5000000 } });
  const award = (await call('alice', 'POST', `/api/bid-packages/${p.id}/award`, { inviteId: inv.inviteId })).body;
  const seen = (await call('alice', 'GET', `/api/projects/${job.id}/rfis`)).body.rfis[0];
  assert.equal(seen.subcontractId, award.subcontracts[0].id);
  assert.equal((await call('pam', 'GET', `/api/projects/${job.id}/rfis`)).body.rfis[0].subcontractId, null, 'no subcontracts for a PM without money rights');
  assert.equal((await call('alice', 'POST', `/api/subcontracts/${seen.subcontractId}/changes`, { title: `${seen.label} ${seen.subject}`, amountCents: 125000 })).status, 204);
});

test('an RFI goes to the engineer, who answers on a private link; the company accepts it before the sub sees it', async () => {
  const { db, call, client, job, sub, mail, upload } = await setup();
  const file = await upload('A3.1.pdf');
  const notSent = await upload('Budget.pdf');
  const r = (await call('alice', 'POST', `/api/projects/${job.id}/rfis`, { subject: 'Beam size', question: 'W8 or W10 at grid C?', sheet: 'S2.0', subId: sub.id, fileIds: [file.id] })).body;
  const sent = await call('pam', 'POST', `/api/rfis/${r.id}/send`, { name: 'Ellen Engineer', email: 'Ellen@Eng.example' });
  assert.deepEqual([sent.body.waitingOn, sent.body.engineerEmail, sent.body.emailed], ['engineer', 'ellen@eng.example', true]);
  assert.equal(mail.at(-1).to, 'ellen@eng.example');
  assert.match(mail.at(-1).text, /W8 or W10 at grid C\?/);
  const token = sent.body.link.split('#')[1];
  // Their page shows the question, the sheet and the files sent; nothing else of the job.
  const page = await client('GET', `/api/public/rfi/${token}`);
  assert.deepEqual([page.body.label, page.body.sheet, page.body.answer, page.body.closed], ['RFI-001', 'S2.0', '', false]);
  assert.deepEqual(page.body.files.map((f) => f.fileName), ['A3.1.pdf']);
  assert.equal((await client('GET', `/api/public/rfi/${token}/files/${file.id}`)).status, 200);
  assert.equal((await client('GET', `/api/public/rfi/${token}/files/${notSent.id}`)).status, 404, 'a job file not sent with the RFI stays private');
  assert.equal((await client('GET', `/api/public/rfi/${'x'.repeat(43)}`)).status, 404);
  assert.equal((await client('POST', `/api/public/rfi/${token}`, { answer: '' })).status, 400);
  assert.equal((await client('POST', `/api/public/rfi/${token}`, { answer: 'W10x26 at grid C.' })).status, 200);
  assert.match(mail.at(-1).subject, /^Engineer answered: RFI-001 Beam size/);
  assert.equal(mail.at(-1).to, 'alice@example.com');
  const back = (await call('alice', 'GET', `/api/projects/${job.id}/rfis`)).body.rfis[0];
  assert.deepEqual([back.status, back.waitingOn, back.answer, back.answeredBy], ['answered', 'us', 'W10x26 at grid C.', 'Ellen Engineer']);
  // The sub's link does not show an answer the company has not accepted.
  const link = (await call('alice', 'POST', `/api/projects/${job.id}/rfi-links`, { subId: sub.id })).body;
  const subToken = link.link.split('#')[1];
  assert.equal((await client('GET', `/api/public/rfi-ask/${subToken}`)).body.rfis[0].answer, '');
  // Accepted as is: the engineer stays the one who answered; the sub can read it now; the engineer's link says settled.
  const accepted = (await call('alice', 'POST', `/api/rfis/${r.id}/answer`, { answer: 'W10x26 at grid C.' })).body;
  assert.deepEqual([accepted.status, accepted.answeredBy], ['closed', 'Ellen Engineer']);
  assert.deepEqual((await client('GET', `/api/public/rfi-ask/${subToken}`)).body.rfis.map((x) => [x.label, x.status, x.answer]), [['RFI-001', 'answered', 'W10x26 at grid C.']]);
  assert.equal((await client('GET', `/api/public/rfi/${token}`)).body.closed, true);
  assert.equal((await client('POST', `/api/public/rfi/${token}`, { answer: 'Changed' })).status, 409);
  // Sending again replaces the engineer's link.
  await call('alice', 'PATCH', `/api/rfis/${r.id}`, { status: 'open' });
  await call('alice', 'POST', `/api/rfis/${r.id}/send`, { email: 'ellen@eng.example' });
  assert.equal((await client('GET', `/api/public/rfi/${token}`)).status, 404);
  void db;
});

test('a sub asks RFIs on their link: one job, their own RFIs only, a daily limit, and the company is told', async () => {
  const { call, client, job, sub, mail } = await setup();
  const other = (await call('alice', 'POST', '/api/subs', { name: 'Volt Pro Electric', email: 'volt@subs.example' })).body;
  assert.equal((await call('pam', 'POST', `/api/projects/${job.id}/rfi-links`, { subId: sub.id })).status, 403, 'links need money rights');
  const made = await call('alice', 'POST', `/api/projects/${job.id}/rfi-links`, { subId: sub.id });
  assert.deepEqual([made.body.subName, made.body.emailed], ['Bright Electric Inc', true]);
  assert.equal(mail.at(-1).to, 'bright@subs.example');
  const token = made.body.link.split('#')[1];
  await call('alice', 'POST', `/api/projects/${job.id}/rfis`, { subject: 'Volt question', question: 'Not for Bright', subId: other.id });
  const asked = await client('POST', `/api/public/rfi-ask/${token}`, { subject: 'Conduit size', question: 'Is 3/4" OK for the home runs?', sheet: 'E1.1' });
  assert.deepEqual([asked.status, asked.body.label], [200, 'RFI-002']);
  assert.match(mail.at(-1).subject, /^New RFI from Bright Electric Inc: RFI-002 Conduit size/);
  const page = (await client('GET', `/api/public/rfi-ask/${token}`)).body;
  assert.deepEqual([page.jobName, page.subName, page.rfis.map((r) => r.label)], ['Chino Retail TI', 'Bright Electric Inc', ['RFI-002']], 'only their own');
  const list = (await call('alice', 'GET', `/api/projects/${job.id}/rfis`)).body;
  assert.deepEqual([list.rfis[0].fromName, list.links.map((l) => l.subName)], ['Bright Electric Inc', ['Bright Electric Inc']]);
  for (let i = 0; i < 19; i += 1) await client('POST', `/api/public/rfi-ask/${token}`, { subject: `Q${i}`, question: 'more' });
  assert.equal((await client('POST', `/api/public/rfi-ask/${token}`, { subject: 'One too many', question: 'x' })).status, 429);
  // A new link replaces the old one.
  await call('alice', 'POST', `/api/projects/${job.id}/rfi-links`, { subId: sub.id });
  assert.equal((await client('GET', `/api/public/rfi-ask/${token}`)).status, 404);
});
