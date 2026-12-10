// Submittals (0060; src/services/submittals.js): items listed per job (many at once, spec sections read from each
// line), packages uploaded as revisions by the sub on their job link or by the company, kept in file storage; the
// company's decision, or the reviewer's on a private link accepted by the company; the sub sees only decisions made;
// the reader's check under the daily cap. projects.edit only, one company only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { memoryStorage } from '../src/services/storage.js';

const PDF = (text = 'package') => new TextEncoder().encode(`%PDF-1.4 ${text}`);

async function setup(extra = {}) {
  const db = await freshDb();
  const mail = [];
  const files = memoryStorage();
  const mailer = { send: async (m) => { mail.push(m); return true; } };
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { mailer, files, ...extra });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  mail.length = 0;
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Chino Retail TI' })).body;
  const sub = (await call('alice', 'POST', '/api/subs', { name: 'Door Pros', trades: ['Doors'], email: 'doors@subs.example' })).body;
  const raw = async (method, path, bytes, user) => {
    const res = await app.request(path, { method, headers: { ...(user ? { 'x-test-user': user } : {}), 'content-type': 'application/pdf' }, body: bytes });
    const isJson = (res.headers.get('content-type') ?? '').includes('json');
    return { status: res.status, body: isJson ? await res.json() : new Uint8Array(await res.arrayBuffer()), headers: res.headers };
  };
  const client = async (method, path, body) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const isJson = (res.headers.get('content-type') ?? '').includes('json');
    return { status: res.status, body: isJson ? await res.json() : new Uint8Array(await res.arrayBuffer()) };
  };
  return { db, call, raw, client, job, sub, mail, files };
}

test('submittals: listing, numbering, checks and who may see them', async () => {
  const { call, job, sub } = await setup();
  const made = (await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { lines: '08 71 00 Door hardware\n081113 - Hollow metal frames\n\nWood doors', subId: sub.id, dueOn: '2026-12-20', requirements: 'Schlage ND series, 626 finish' })).body;
  assert.deepEqual(made.map((s) => [s.label, s.specSection, s.title, s.fromName, s.status]), [
    ['S-001', '08 71 00', 'Door hardware', 'Door Pros', 'requested'],
    ['S-002', '081113', 'Hollow metal frames', 'Door Pros', 'requested'],
    ['S-003', '', 'Wood doors', 'Door Pros', 'requested'],
  ]);
  // A PM (no money rights) adds one with a typed name.
  const one = await call('pam', 'POST', `/api/projects/${job.id}/submittals`, { specSection: '09 30 00', title: 'Tile', fromName: 'Tile Co' });
  assert.deepEqual([one.status, one.body[0].label], [200, 'S-004']);
  assert.equal((await call('pam', 'POST', `/api/projects/${job.id}/submittals`, { title: 'X', subId: sub.id })).status, 400, 'a PM cannot name a sub they cannot see');
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { title: '' })).status, 400);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { title: 'X', dueOn: 'soon' })).status, 400);
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/submittals`)).status, 403, 'crew see none');
  assert.equal((await call('bob', 'PATCH', `/api/submittals/${made[0].id}`, { title: 'Mine' })).status, 404);
  const list = (await call('pam', 'GET', `/api/projects/${job.id}/submittals`)).body;
  assert.deepEqual([list.submittals.length, list.links], [4, null]);
  assert.equal((await call('alice', 'PATCH', `/api/submittals/${made[2].id}`, { title: 'Wood doors and frames', specSection: '08 14 16' })).body.specSection, '08 14 16');
});

test('the company uploads a package and decides; every revision is kept; the sub is told', async () => {
  const { call, raw, job, sub, mail, files } = await setup();
  const [s] = (await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { title: 'Door hardware', subId: sub.id })).body;
  assert.equal((await raw('POST', `/api/submittals/${s.id}/revisions?name=hw.pdf`, new TextEncoder().encode('not a pdf'), 'alice')).status, 400);
  const up = await raw('POST', `/api/submittals/${s.id}/revisions?name=${encodeURIComponent('Hardware set.pdf')}`, PDF('rev0'), 'pam');
  assert.deepEqual([up.status, up.body.status, up.body.revisions.map((r) => [r.rev, r.fileName, r.submittedBy])], [200, 'submitted', [[0, 'Hardware set.pdf', 'us']]]);
  assert.equal(files.objects.size, 1);
  assert.equal((await call('alice', 'POST', `/api/submittals/${s.id}/decide`, { decision: 'revise_resubmit' })).status, 400, 'revise needs a reason');
  const d = await call('pam', 'POST', `/api/submittals/${s.id}/decide`, { decision: 'revise_resubmit', notes: 'Finish must be 626, not 613.' });
  assert.deepEqual([d.body.status, d.body.revisions[0].decision, d.body.revisions[0].decidedBy, d.body.emailed], ['revise_resubmit', 'revise_resubmit', 'pam', true]);
  assert.equal(mail.at(-1).to, 'doors@subs.example');
  assert.match(mail.at(-1).subject, /^Revise and resubmit: S-001 Door hardware/);
  const again = await raw('POST', `/api/submittals/${s.id}/revisions?name=hw2.pdf`, PDF('rev1'), 'alice');
  assert.deepEqual(again.body.revisions.map((r) => [r.rev, r.decision]), [[1, null], [0, 'revise_resubmit']]);
  const file = await raw('GET', `/api/submittals/${s.id}/revisions/0/file`, undefined, 'alice');
  assert.deepEqual([file.status, new TextDecoder().decode(file.body)], [200, '%PDF-1.4 rev0']);
  assert.equal((await raw('GET', `/api/submittals/${s.id}/revisions/0/file`, undefined, 'carl')).status, 403);
  assert.equal((await call('alice', 'POST', `/api/submittals/${s.id}/decide`, { decision: 'approved' })).body.status, 'approved');
  // Deleting removes the packages from storage too.
  assert.equal((await call('alice', 'DELETE', `/api/submittals/${s.id}`)).status, 204);
  assert.equal(files.objects.size, 0);
});

test('the sub uploads on their job link and sees only decisions made; the reviewer reviews on a private link', async () => {
  const { call, raw, client, job, sub, mail } = await setup();
  const other = (await call('alice', 'POST', '/api/subs', { name: 'Tile Co', email: 'tile@subs.example' })).body;
  const [hw] = (await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { title: 'Door hardware', specSection: '08 71 00', subId: sub.id, requirements: 'Schlage ND, 626' })).body;
  const [tile] = (await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { title: 'Tile', subId: other.id })).body;
  const token = (await call('alice', 'POST', `/api/projects/${job.id}/rfi-links`, { subId: sub.id })).body.link.split('#')[1];
  assert.match(mail.at(-1).subject, /RFIs and submittals/);
  const mine = (await client('GET', `/api/public/rfi-ask/${token}/submittals`)).body;
  assert.deepEqual(mine.map((s) => [s.label, s.status, s.requirements]), [['S-001', 'requested', 'Schlage ND, 626']], 'only their own');
  assert.equal((await raw('POST', `/api/public/rfi-ask/${token}/submittals/${tile.id}?name=x.pdf`, PDF())).status, 404, 'not another sub\'s');
  const up = await raw('POST', `/api/public/rfi-ask/${token}/submittals/${hw.id}?name=hw.pdf&notes=${encodeURIComponent('Cut sheets attached')}`, PDF('sub rev0'));
  assert.deepEqual([up.status, up.body.rev], [200, 0]);
  assert.match(mail.at(-1).subject, /^Package in from Door Pros \(Rev 0\): S-001 Door hardware/);
  assert.equal((await client('GET', `/api/public/rfi-ask/${token}/submittals`)).body[0].status, 'in_review');
  assert.equal(new TextDecoder().decode((await client('GET', `/api/public/rfi-ask/${token}/submittals/${hw.id}/files/0`)).body), '%PDF-1.4 sub rev0');
  // To the architect.
  const sent = await call('alice', 'POST', `/api/submittals/${hw.id}/send`, { name: 'Ann Architect', email: 'ann@arch.example' });
  assert.deepEqual([sent.body.status, sent.body.emailed], ['with_reviewer', true]);
  assert.match(mail.at(-1).subject, /^Submittal for review: S-001 Door hardware/);
  const rt = sent.body.link.split('#')[1];
  const view = (await client('GET', `/api/public/submittal/${rt}`)).body;
  assert.deepEqual([view.label, view.rev, view.fileName, view.requirements, view.decision], ['S-001', 0, 'hw.pdf', 'Schlage ND, 626', null]);
  assert.equal(new TextDecoder().decode((await client('GET', `/api/public/submittal/${rt}/file`)).body), '%PDF-1.4 sub rev0');
  assert.equal((await client('POST', `/api/public/submittal/${rt}`, { decision: 'rejected' })).status, 400);
  assert.equal((await client('POST', `/api/public/submittal/${rt}`, { decision: 'approved_as_noted', notes: 'Provide 626 at all levers.' })).status, 200);
  assert.match(mail.at(-1).subject, /^Reviewed \(Approved as noted\): S-001/);
  const back = (await call('alice', 'GET', `/api/projects/${job.id}/submittals`)).body.submittals[0];
  assert.deepEqual([back.status, back.revisions[0].reviewerDecision, back.revisions[0].reviewerBy, back.revisions[0].decision], ['reviewed', 'approved_as_noted', 'Ann Architect', null]);
  assert.equal((await client('GET', `/api/public/rfi-ask/${token}/submittals`)).body[0].revisions[0].decision, null, 'the sub does not see the reviewer\'s decision before the company accepts it');
  // Accepted: the sub sees it; the reviewer's link stops.
  await call('alice', 'POST', `/api/submittals/${hw.id}/decide`, { decision: 'approved_as_noted', notes: 'Provide 626 at all levers.' });
  const seen = (await client('GET', `/api/public/rfi-ask/${token}/submittals`)).body[0];
  assert.deepEqual([seen.status, seen.revisions[0].decision, seen.revisions[0].decisionNotes], ['approved_as_noted', 'approved_as_noted', 'Provide 626 at all levers.']);
  assert.equal((await client('GET', `/api/public/submittal/${rt}`)).status, 404);
  assert.equal((await raw('POST', `/api/public/rfi-ask/${token}/submittals/${hw.id}?name=x.pdf`, PDF())).status, 409, 'approved: no more uploads from the sub');
});

test('the reader checks a package against the requirements, under the daily cap', async () => {
  let asked = null;
  const reader = {
    configured: true,
    dailyCapMicros: 25_000_000,
    checkSubmittal: async (bytes, job) => { asked = { size: bytes.length, ...job }; return { summary: 'Finish differs.', items: [{ requirement: 'Finish 626', status: 'differs', found: '613 shown', page: 3 }], costMicros: 120_000 }; },
  };
  const { call, raw, job } = await setup({ reader });
  const [s] = (await call('alice', 'POST', `/api/projects/${job.id}/submittals`, { title: 'Door hardware', specSection: '08 71 00', requirements: 'Finish 626' })).body;
  assert.equal((await call('alice', 'POST', `/api/submittals/${s.id}/check`)).status, 404, 'nothing to check before a package');
  await raw('POST', `/api/submittals/${s.id}/revisions?name=hw.pdf`, PDF(), 'alice');
  const check = await call('pam', 'POST', `/api/submittals/${s.id}/check`);
  assert.deepEqual([check.status, check.body.items[0].status, asked.requirements, asked.specSection], [200, 'differs', 'Finish 626', '08 71 00']);
  const saved = (await call('alice', 'GET', `/api/projects/${job.id}/submittals`)).body.submittals[0].revisions[0];
  assert.equal(saved.aiCheck.summary, 'Finish differs.');
  assert.ok(saved.aiCheckedAt);
});
