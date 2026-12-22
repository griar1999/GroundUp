// Text alerts (src/services/sms.js): only to people with a mobile number who take texts, only
// for alerts the company has on, once per occasion, with the opt-out line on the first text,
// and never across companies. Twilio is a stand-in that records what it was asked to send.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createTexter, runDailyTexts, e164, pacificDay } from '../src/services/sms.js';
import { withSystem } from '../src/db/tenant.js';

async function setup() {
  const texts = [];
  let refuse = null;
  const fakeTwilio = async (url, init) => {
    const form = new URLSearchParams(init.body);
    assert.match(String(url), /^https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/AC1\/Messages\.json$/);
    assert.equal(init.headers.authorization, `Basic ${btoa('AC1:secret')}`);
    if (refuse) return new Response(JSON.stringify({ code: refuse }), { status: 400 });
    texts.push({ to: form.get('To'), from: form.get('From'), body: form.get('Body') });
    return new Response('{}', { status: 201 });
  };
  const texter = createTexter({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret', TWILIO_FROM: '+15550001111' }, fakeTwilio);
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { texter });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  // The two invitations also went by text (checked in their own test); alerts start from an empty record.
  const inviteTexts = texts.splice(0);
  const members = (await call('alice', 'GET', '/api/members')).body;
  const carl = members.find((m) => m.email === 'carl@example.com');
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'Sample Client', address: '912 E 12th St', city: 'Los Angeles' })).body;
  return { db, texter, texts, inviteTexts, call, carl, job, setRefuse: (code) => { refuse = code; } };
}

test('numbers are made ready for Twilio or refused', () => {
  assert.equal(e164('(661) 555-0142'), '+16615550142');
  assert.equal(e164('1 661 555 0142'), '+16615550142');
  assert.equal(e164('+44 20 7946 0958'), '+442079460958');
  for (const bad of ['', '555-0142', 'call me', '12345678901234567']) assert.equal(e164(bad), null);
});

test('an invitation is texted to its mobile with the link, and the number becomes the profile mobile', async () => {
  const { inviteTexts, call, carl } = await setup();
  assert.equal(inviteTexts.length, 2);
  assert.equal(inviteTexts[1].to, '+15035550100');
  assert.match(inviteTexts[1].body, /invited you to join Alpha Builders on Tectura\. Sign up with carl@example\.com here: http\S+\/invite\?token=[0-9a-f]{64} \(works for 7 days\) Reply STOP to opt out, HELP for help\. Msg & data rates may apply\.$/);
  // Accepting copied the number to the Team profile; texting alerts stay off until turned on.
  assert.deepEqual([carl.mobile, carl.smsOk], ['+15035550100', false]);
  // Required for the company's own people, checked, optional for an outside collaborator.
  assert.equal((await call('alice', 'POST', '/api/invitations', { email: 'nina@example.com', role: 'crew' })).body.error, 'mobile_required');
  assert.equal((await call('alice', 'POST', '/api/invitations', { email: 'nina@example.com', mobile: '555-01', role: 'crew' })).body.error, 'invalid_mobile');
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Guest job' })).body;
  const guest = await call('alice', 'POST', '/api/invitations', { email: 'gail@example.com', role: 'guest', projectId: job.id });
  assert.equal(guest.status, 200);
  assert.equal(guest.body.texted, false);
  // Re-sending keeps the number and texts the new link.
  const pending = await call('alice', 'POST', '/api/invitations', { email: 'nina@example.com', mobile: '(213) 555-0199', role: 'crew' });
  assert.deepEqual([pending.body.emailed !== undefined, pending.body.texted], [true, true]);
  const again = await call('alice', 'POST', `/api/invitations/${pending.body.id}/resend`);
  assert.equal(again.body.texted, true);
  assert.equal((await call('alice', 'GET', '/api/invitations')).body.find((i) => i.email === 'nina@example.com').mobile, '+12135550199');
});

test('crew are texted when put on a job, once, and only if they take texts', async () => {
  const { texts, call, carl, job } = await setup();
  // No number, or the switch off: nothing goes out.
  await call('alice', 'PUT', `/api/projects/${job.id}/crew/${carl.userId}`);
  assert.equal(texts.length, 0);
  await call('alice', 'DELETE', `/api/projects/${job.id}/crew/${carl.userId}`);
  await call('alice', 'PATCH', `/api/members/${carl.id}`, { mobile: '(661) 555-0142' });
  await call('alice', 'PUT', `/api/projects/${job.id}/crew/${carl.userId}`);
  assert.equal(texts.length, 0);
  await call('alice', 'DELETE', `/api/projects/${job.id}/crew/${carl.userId}`);

  assert.equal((await call('alice', 'PATCH', `/api/members/${carl.id}`, { smsOk: true })).status, 200);
  assert.deepEqual((await call('alice', 'GET', '/api/members')).body.filter((m) => m.id === carl.id).map((m) => [m.mobile, m.smsOk]), [['(661) 555-0142', true]]);
  await call('alice', 'PUT', `/api/projects/${job.id}/crew/${carl.userId}`);
  assert.deepEqual(texts, [{ to: '+16615550142', from: '+15550001111', body: "Alpha Builders: You're on UPS 6626, 912 E 12th St, Los Angeles. Reply STOP to opt out, HELP for help. Msg & data rates may apply." }]);
  // Taken off and put on again: not texted a second time.
  await call('alice', 'DELETE', `/api/projects/${job.id}/crew/${carl.userId}`);
  await call('alice', 'PUT', `/api/projects/${job.id}/crew/${carl.userId}`);
  assert.equal(texts.length, 1);

  // The job's record of texts: who and what kind, never the number or the wording.
  const log = (await call('alice', 'GET', `/api/projects/${job.id}/texts`)).body;
  assert.deepEqual(log.map((t) => [t.label, t.to, t.status]), [['Put on a job', 'carl', 'sent']]);
  assert.ok(!JSON.stringify(log).includes('6615550142'));
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/texts`)).status, 403);
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/texts`)).body.length, 0);
  // Only owner and office change a member's texting.
  assert.equal((await call('pam', 'PATCH', `/api/members/${carl.id}`, { smsOk: false })).status, 403);
  assert.equal((await call('alice', 'PATCH', `/api/members/${carl.id}`, { smsOk: 'yes' })).status, 400);
});

test('clients are told of the schedule, deliveries, invoices and payments; switches and STOP are respected', async () => {
  const { db, texts, call, job, setRefuse } = await setup();
  const clientId = job.clientId;
  // Not agreed yet: nothing.
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: '2027-01-14' });
  assert.equal(texts.length, 0);
  await call('alice', 'PATCH', `/api/clients/${clientId}`, { mobile: '213-555-0100', smsOk: true });
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: '2027-01-15' });
  assert.equal(texts[0].body, 'Alpha Builders: The schedule for UPS 6626 is set. Construction starts Jan 15. Reply STOP to opt out, HELP for help. Msg & data rates may apply.');
  assert.equal(texts[0].to, '+12135550100');
  // Saving the same date again says nothing; another field says nothing.
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: '2027-01-15' });
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { notes: 'x' });
  assert.equal(texts.length, 1);

  // A delivery step given a date; an ordinary step is not a delivery.
  const floor = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Floor delivery' })).body;
  const walk = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Walkthrough', dueDate: '2027-01-05', dueTime: '09:00' })).body;
  assert.ok(walk.id);
  await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { dueDate: '2027-01-07', dueTime: '09:00' });
  assert.equal(texts.length, 2);
  assert.equal(texts[1].body, 'Alpha Builders: Floor delivery for UPS 6626 is scheduled for Jan 7.');
  await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { dueDate: '2027-01-07', dueTime: '09:00' });
  assert.equal(texts.length, 2);

  // The company switches an alert off.
  const settings = (await call('alice', 'GET', '/api/settings/texts')).body;
  assert.equal(settings.available, true);
  assert.equal(settings.alerts.length, 10);
  assert.ok(settings.alerts.every((a) => a.on));
  assert.equal((await call('alice', 'PUT', '/api/settings/texts', { delivery_scheduled: false, made_up: true })).body.alerts.find((a) => a.key === 'delivery_scheduled').on, false);
  await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { dueDate: '2027-01-08', dueTime: '09:00' });
  assert.equal(texts.length, 2);
  assert.equal((await call('pam', 'GET', '/api/settings/texts')).status, 403);
  assert.equal((await call('bob', 'GET', '/api/settings/texts')).body.alerts.find((a) => a.key === 'delivery_scheduled').on, true);

  // A payment recorded.
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 100000 });
  await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Deposit', amountCents: 50000 });
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/receipts`, { amountCents: 50000, receivedOn: '2026-12-06', method: 'check' })).status, 200);
  assert.equal(texts[2].body, 'Alpha Builders: Thank you. We received your payment for UPS 6626.');

  // The client replied STOP: Twilio refuses with 21610 and their switch goes off.
  setRefuse('21610');
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: '2027-01-20' });
  assert.equal(texts.length, 3);
  assert.equal((await call('alice', 'GET', `/api/clients/${clientId}`)).body.smsOk, false);
  const failed = (await withSystem(db, (tx) => tx.query(`SELECT status, error_code FROM sms_log WHERE kind = 'schedule_set' ORDER BY created_at DESC LIMIT 1`))).rows[0];
  assert.deepEqual(failed, { status: 'failed', error_code: '21610' });
});

test('the daily run sends start reminders, construction start and delivery reminders once', async () => {
  const { db, texter, texts, call, carl, job } = await setup();
  const today = pacificDay();
  const plus = (n) => new Date(Date.parse(`${today}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  await call('alice', 'PATCH', `/api/members/${carl.id}`, { mobile: '661-555-0142', smsOk: true });
  await call('alice', 'PATCH', `/api/clients/${job.clientId}`, { mobile: '213-555-0100', smsOk: true });
  await call('alice', 'PUT', `/api/projects/${job.id}/crew/${carl.userId}`);
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: plus(7) });
  await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Fixture delivery', dueDate: plus(1), dueTime: '09:00' });
  texts.length = 0;

  assert.equal(await runDailyTexts({ db, texter, today }), 2);
  assert.deepEqual(texts.map((t) => [t.to, t.body.replace(/, [A-Z][a-z]{2} \d+\.$/, '.')]), [
    ['+16615550142', 'Alpha Builders: UPS 6626 starts in 7 days.'],
    ['+12135550100', 'Alpha Builders: Reminder, Fixture delivery for UPS 6626 is tomorrow.'],
  ]);
  // Run again the same day: nothing new.
  assert.equal(await runDailyTexts({ db, texter, today }), 0);
  // Six days later it starts tomorrow; on the day the client hears construction starts.
  assert.equal(await runDailyTexts({ db, texter, today: plus(6) }), 1);
  assert.match(texts[2].body, /^Alpha Builders: UPS 6626 starts tomorrow, /);
  assert.equal(await runDailyTexts({ db, texter, today: plus(7) }), 1);
  assert.equal(texts[3].body, 'Alpha Builders: Construction on UPS 6626 starts today.');
  // Without Twilio set up nothing is attempted.
  assert.equal(await runDailyTexts({ db, texter: createTexter({}), today: plus(1) }), 0);
});

test('Brevo carries the texts when it is set up: its own address, key header and number format, no STOP line', async () => {
  const asked = [];
  const texter = createTexter({ BREVO_API_KEY: 'key1', BREVO_SMS_SENDER: '18005550100', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM: '+1' }, async (url, init) => {
    asked.push({ url: String(url), key: init.headers['api-key'], body: JSON.parse(init.body) });
    return asked.length === 1 ? new Response(JSON.stringify({ messageId: 1 }), { status: 201 }) : new Response(JSON.stringify({ code: 'not_enough_credits', message: 'x' }), { status: 402 });
  });
  assert.deepEqual([texter.configured, texter.provider, texter.optOutLine], [true, 'brevo', false]);
  assert.deepEqual(await texter.send('+12135550100', 'Alpha Builders: hello'), { ok: true, code: '' });
  assert.deepEqual(asked[0], { url: 'https://api.brevo.com/v3/transactionalSMS/send', key: 'key1', body: { sender: '18005550100', recipient: '12135550100', content: 'Alpha Builders: hello', type: 'transactional' } });
  assert.deepEqual(await texter.send('+12135550100', 'again'), { ok: false, code: 'not_enough_credits' });

  // Through the app: the first text carries no STOP line with Brevo.
  const sent = [];
  const brevo = createTexter({ BREVO_API_KEY: 'key1', BREVO_SMS_SENDER: '18005550100' }, async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}', { status: 201 }); });
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') }, { texter: brevo });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'Sample Client' })).body;
  await call('alice', 'PATCH', `/api/clients/${job.clientId}`, { mobile: '213-555-0100', smsOk: true });
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: '2027-01-15' });
  assert.deepEqual(sent.map((m) => [m.recipient, m.content]), [['12135550100', 'Alpha Builders: The schedule for UPS 6626 is set. Construction starts Jan 15.']]);
  // Neither service set up: nothing can be sent.
  assert.equal(createTexter({}).configured, false);
});

test('subcontractors on the job get the team texts when they agreed; STOP turns them off', async () => {
  const { db, texter, texts, call, job, setRefuse } = await setup();
  const today = pacificDay();
  const plus = (n) => new Date(Date.parse(`${today}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const yes = (await call('alice', 'POST', '/api/subs', { name: 'Valley Electric', trades: ['Electrical'], contactName: 'Ray', phone: '661-555-0110', smsOk: true })).body;
  const no = (await call('alice', 'POST', '/api/subs', { name: 'Kern Plumbing', trades: ['Plumbing'], phone: '661-555-0111' })).body;
  const off = (await call('alice', 'POST', '/api/subs', { name: 'Off Job Drywall', trades: ['Drywall'], phone: '661-555-0112', smsOk: true })).body;
  assert.equal(yes.smsOk, true);
  assert.equal(no.smsOk, false);
  // Subcontracts on the job for the first two (the third has none, so it is not on the job).
  const company = (await db.query('SELECT company_id FROM projects WHERE id = $1', [job.id])).rows[0].company_id;
  const pkg = (await db.query("INSERT INTO bid_packages (company_id, project_id, trade, scope) VALUES ($1, $2, 'Electrical', '[]') RETURNING id", [company, job.id])).rows[0].id;
  for (const s of [yes, no]) await db.query("INSERT INTO subcontracts (company_id, project_id, package_id, sub_id, item_keys, amount_cents) VALUES ($1, $2, $3, $4, '{a}', 100)", [company, job.id, pkg, s.id]);
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { startDate: plus(7) });
  texts.length = 0;
  assert.equal(await runDailyTexts({ db, texter, today }), 1);
  assert.equal(texts[0].to, '+16615550110');
  assert.match(texts[0].body, /^Alpha Builders: UPS 6626 starts in 7 days/);
  assert.equal((await db.query("SELECT recipient_kind FROM sms_log WHERE recipient_id = $1", [yes.id])).rows[0].recipient_kind, 'sub');
  assert.ok(off.id);
  // A STOP reply (Twilio 21610) turns the sub's switch off.
  setRefuse('21610');
  await runDailyTexts({ db, texter, today: plus(6) });
  assert.equal((await call('alice', 'GET', '/api/subs')).body.find((s) => s.id === yes.id).smsOk, false);
});
