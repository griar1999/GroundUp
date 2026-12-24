// Invoicing (src/services/invoices.js): invoices raised when a milestone's
// schedule step is checked off, sent automatically or after approval, the
// client's private page, the daily reminder, and who may see or do what.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withSystem } from '../src/db/tenant.js';
import { createMailer } from '../src/services/email.js';
import { runReminders, pacificToday, termsDays } from '../src/services/invoices.js';

async function setup({ mode = 'auto' } = {}) {
  const db = await freshDb();
  const sent = [];
  const mailer = createMailer({ apiKey: 'k', fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; } });
  const { call, app } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam'), carl: person('carl') }, { mailer, invoiceLinkKey: Buffer.alloc(32, 7).toString('base64') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  for (const [who, role] of [['pam', 'pm'], ['carl', 'crew']]) {
    const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: `${who}@example.com`, role })).body;
    await call(who, 'POST', '/api/invitations/accept', { token: inv.token });
  }
  await call('alice', 'PUT', '/api/settings/invoicing', { mode, reminderDays: 3 });
  // Two milestones; the second is tied to the starter step "Construction start".
  const step = (await call('alice', 'GET', '/api/settings/statuses')).body.find((s) => s.kind === 'step');
  await call('alice', 'POST', '/api/settings/milestones', { label: 'Deposit', percent: 10 });
  const start = (await call('alice', 'POST', '/api/settings/milestones', { label: 'Start', percent: 90 })).body;
  const tied = await call('alice', 'PATCH', `/api/settings/milestones/${start.id}`, { stepId: step.id });
  assert.equal(tied.body.stepLabel, step.label);
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626', clientName: 'Pat Client', clientEmail: 'pat@client.example' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 10000000, paymentStatusId: null });
  const lines = (await call('alice', 'POST', `/api/projects/${job.id}/payments/from-milestones`)).body;
  const task = (await call('alice', 'GET', `/api/projects/${job.id}`)).body.tasks.find((t) => t.title === step.label);
  sent.length = 0;
  return { db, call, app, job, lines, task, step, sent, mailer };
}

test('lines made from milestones remember their step; settings are the owner\'s', async () => {
  const { call, lines, step } = await setup();
  assert.deepEqual(lines.map((l) => l.invoiceStep), ['', step.label]);
  assert.deepEqual((await call('alice', 'GET', '/api/settings/invoicing')).body, { mode: 'auto', reminderDays: 3, nextNumber: 1001, note: '', markupPercent: 10 });
  assert.equal((await call('pam', 'GET', '/api/settings/invoicing')).status, 403);
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'sometimes', reminderDays: 3 })).status, 400);
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'auto', reminderDays: 4 })).status, 400);
  // Another company's step cannot be tied to a milestone.
  const theirs = (await call('bob', 'POST', '/api/settings/milestones', { label: 'All', percent: 100 })).body;
  assert.equal((await call('bob', 'PATCH', `/api/settings/milestones/${theirs.id}`, { stepId: step.id })).status, 400);
  // A new company waits for approval until its owner says otherwise.
  assert.equal((await call('bob', 'GET', '/api/settings/invoicing')).body.mode, 'approval');
});

test('automatic: a project manager checks the step off and the invoice goes to the client', async () => {
  const { call, app, job, lines, task, sent } = await setup();
  // Pam runs jobs but may not see money; the tick is hers, the invoice the server's.
  assert.equal((await call('pam', 'PATCH', `/api/tasks/${task.id}`, { isDone: true })).status, 200);
  assert.equal((await call('pam', 'GET', `/api/projects/${job.id}/invoices`)).status, 403);
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/invoices`)).status, 403);
  const list = (await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body;
  assert.deepEqual(list.map((i) => [i.number, i.status, i.paymentId, i.sentTo, i.issuedOn]), [[1001, 'sent', lines[1].id, 'pat@client.example', pacificToday()]]);
  const line = (await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body[1];
  assert.equal(line.billedOn, pacificToday());
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['pat@client.example']);
  assert.equal(sent[0].subject, 'Invoice 1001 for UPS 6626: $90,000.00');
  assert.match(sent[0].from, /^Alpha Builders via Tectura </);
  assert.equal(sent[0].reply_to, 'alice@example.com');
  // The private link opens the invoice without a login, and nothing else does.
  const token = sent[0].text.match(/\/invoice#([\w-]+)/)[1];
  const page = await app.request(`http://localhost/api/public/invoice/${token}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const view = await page.json();
  assert.deepEqual([view.number, view.companyName, view.jobName, view.clientName, view.title, view.amountCents, view.paidCents], [1001, 'Alpha Builders', 'UPS 6626', 'Pat Client', 'Start (90%)', 9000000, 0]);
  assert.equal((await app.request(`http://localhost/api/public/invoice/${token.slice(0, -1)}x`)).status, 404);
  assert.equal((await app.request('http://localhost/api/public/invoice/short')).status, 404);
  // Unticking and ticking again never bills twice.
  await call('pam', 'PATCH', `/api/tasks/${task.id}`, { isDone: false });
  await call('pam', 'PATCH', `/api/tasks/${task.id}`, { isDone: true });
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body.length, 1);
  assert.equal(sent.length, 1);
  // A part payment shows on the client's page.
  await call('alice', 'POST', `/api/projects/${job.id}/receipts`, { amountCents: 1000000, receivedOn: pacificToday(), method: 'check', reference: '5521', paymentId: lines[1].id });
  assert.equal((await (await app.request(`http://localhost/api/public/invoice/${token}`)).json()).paidCents, 1000000);
});

test('after approval: the invoice waits, then a person who handles money sends it', async () => {
  const { call, app, job, lines, task, sent } = await setup({ mode: 'approval' });
  await call('pam', 'PATCH', `/api/tasks/${task.id}`, { isDone: true });
  let list = (await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body;
  assert.deepEqual(list.map((i) => [i.number, i.status]), [[1001, 'pending']]);
  assert.equal(sent.length, 0);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body[1].billedOn, null);
  // Not Pam, not crew, not another company.
  assert.equal((await call('pam', 'POST', `/api/payments/${lines[1].id}/invoice`)).status, 403);
  assert.equal((await call('carl', 'POST', `/api/payments/${lines[1].id}/invoice`)).status, 403);
  assert.equal((await call('bob', 'POST', `/api/payments/${lines[1].id}/invoice`)).status, 404);
  const out = await call('alice', 'POST', `/api/payments/${lines[1].id}/invoice`);
  assert.deepEqual([out.status, out.body.invoice.status, out.body.invoice.number, out.body.emailed], [200, 'sent', 1001, true]);
  assert.equal(sent.length, 1);
  // A line with no step is invoiced by hand and takes the next number.
  const byHand = await call('alice', 'POST', `/api/payments/${lines[0].id}/invoice`);
  assert.equal(byHand.body.invoice.number, 1002);
  // Sending again keeps the link: the e-mailed one still works and is the one sent again (owner, 2026-12-20).
  const first = sent[1].text.match(/\/invoice#([\w-]+)/)[1];
  const again = await call('alice', 'POST', `/api/payments/${lines[0].id}/invoice`);
  assert.equal(again.body.invoice.number, 1002);
  assert.equal(again.body.link.split('#')[1], first);
  assert.equal((await app.request(`http://localhost/api/public/invoice/${again.body.link.split('#')[1]}`)).status, 200);
  // The owner chooses the numbering, but never back onto a number already used.
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'approval', reminderDays: 3, nextNumber: 1002 })).status, 400);
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'approval', reminderDays: 3, nextNumber: 2.5 })).status, 400);
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'approval', reminderDays: 3, nextNumber: 5000 })).body.nextNumber, 5000);
  const extra = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Extra', amountCents: 10000 })).body;
  assert.equal((await call('alice', 'POST', `/api/payments/${extra.id}/invoice`)).body.invoice.number, 5000);
  // The other company's numbers are its own.
  const theirJob = (await call('bob', 'POST', '/api/projects', { name: 'Their job' })).body;
  await call('bob', 'PUT', `/api/projects/${theirJob.id}/money`, { contractAmountCents: 500000, paymentStatusId: null });
  const theirLine = (await call('bob', 'POST', `/api/projects/${theirJob.id}/payments`, { title: 'All', amountCents: 500000 })).body;
  assert.equal((await call('bob', 'POST', `/api/payments/${theirLine.id}/invoice`)).body.invoice.number, 1001);
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/invoices`)).status, 404);
});

test('the app role cannot write invoices, and the module can be switched off', async () => {
  const { db, call, job, lines, task } = await setup();
  const { withTenant } = await import('../src/db/tenant.js');
  const me = (await call('alice', 'GET', '/api/me')).body;
  const ctx = { companyId: me.current.companyId, userId: me.user.id, role: 'owner' };
  await assert.rejects(withTenant(db, ctx, (tx) => tx.query(
    'INSERT INTO invoices (company_id, project_id, payment_id, number, issued_on) VALUES ($1, $2, $3, 1, now())', [ctx.companyId, job.id, lines[0].id])), /permission denied/);
  assert.equal((await call('alice', 'PUT', '/api/modules/invoicing', { on: false })).status, 200);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).status, 403);
  await call('pam', 'PATCH', `/api/tasks/${task.id}`, { isDone: true });
  await call('alice', 'PUT', '/api/modules/invoicing', { on: true });
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body, []);
});

test('the reminder goes to owner and client once, before the step, and bills nothing', async () => {
  const { db, call, job, task, sent, mailer } = await setup();
  await call('alice', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2027-01-14', dueTime: '08:00' });
  // Too early, then within three days.
  assert.equal(await runReminders({ db, mailer, today: '2027-01-10' }), 0);
  // With email not set up nothing is sent and nothing is marked as reminded.
  assert.equal(await runReminders({ db, mailer: createMailer(), today: '2027-01-11' }), 0);
  assert.equal(await runReminders({ db, mailer, today: '2027-01-11' }), 1);
  assert.deepEqual(sent.map((m) => m.to[0]).sort(), ['alice@example.com', 'pat@client.example']);
  assert.equal(sent[0].subject, 'Construction start for UPS 6626 is scheduled for Jan 14, 2027');
  assert.match(sent[0].text, /Start \(90%\) payment of \$90,000\.00/);
  assert.doesNotMatch(sent[0].text, /https?:/);
  assert.equal(await runReminders({ db, mailer, today: '2027-01-12' }), 0);
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body, []);
  // Rescheduled: reminded about again. Done: never.
  await call('alice', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2027-01-20', dueTime: '08:00' });
  assert.equal(await runReminders({ db, mailer, today: '2027-01-18' }), 1);
  await call('alice', 'PATCH', `/api/tasks/${task.id}`, { dueDate: '2027-02-01', dueTime: '08:00', isDone: true });
  assert.equal(await runReminders({ db, mailer, today: '2027-01-30' }), 0);
});

test('the whole job on one invoice: contract and change orders, paid to date, balance due', async () => {
  const { call, app, job, lines, sent } = await setup({ mode: 'approval' });
  // A change order raises the contract by its amount: 100,000 + 530 = 100,530.
  await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'HD Material', amountCents: 53000, changeOrder: true });
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'approval', reminderDays: 3, note: 'Wire to Sample Bank\nAccount 000' })).body.note, 'Wire to Sample Bank\nAccount 000');
  assert.equal((await call('pam', 'POST', `/api/projects/${job.id}/invoice`)).status, 403, 'a PM without the money permission cannot send it');
  assert.equal((await call('bob', 'POST', `/api/projects/${job.id}/invoice`)).status, 404, "another company cannot reach the job");

  const out = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body;
  assert.equal(out.emailed, true);
  assert.match(sent.at(-1).subject, /\$100,530\.00/, 'the e-mail names the whole balance');
  const page = await (await app.request(`http://localhost/api/public/invoice/${out.link.split('#')[1]}`)).json();
  assert.deepEqual(page.lines, [{ product: 'Contract', description: 'UPS 6626', amountCents: 10000000 }, { product: 'Change Order', description: 'HD Material', amountCents: 53000 }]);
  assert.deepEqual([page.totalCents, page.paidCents, page.note, page.companyName], [10053000, 0, 'Wire to Sample Bank\nAccount 000', 'Alpha Builders']);
  assert.ok(!('companyId' in page) && !('projectId' in page), 'no internal ids on the public page');
  // Every line of the job is billed the day the full invoice goes out.
  assert.ok((await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body.every((p) => p.billedOn));

  // Sending again keeps the number and the link; a job has one whole-job invoice.
  const again = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body;
  assert.equal(again.invoice.number, out.invoice.number);
  assert.equal(again.link, out.link);
  // Money received shows as paid; a line's own invoice still lists only that line.
  await call('alice', 'POST', `/api/projects/${job.id}/receipts`, { amountCents: 1000000, receivedOn: '2026-12-06', method: 'check', paymentId: lines[0].id });
  const now = await (await app.request(`http://localhost/api/public/invoice/${again.link.split('#')[1]}`)).json();
  assert.deepEqual([now.totalCents, now.paidCents], [10053000, 1000000]);
  const one = (await call('alice', 'POST', `/api/payments/${lines[1].id}/invoice`)).body;
  const single = await (await app.request(`http://localhost/api/public/invoice/${one.link.split('#')[1]}`)).json();
  assert.deepEqual(single.lines, [{ product: 'Payment', description: lines[1].title, amountCents: lines[1].amountCents }]);
});

test('a deposit paid on a QuickBooks invoice counts as payment on the whole-job invoice', async () => {
  const { db, call, app, job } = await setup({ mode: 'approval' });
  // The books show a paid invoice for 15% of the 100,000 contract (the deposit), and one still open.
  await db.query(`INSERT INTO qb_invoices (company_id, project_id, qb_id, doc_number, total_cents, balance_cents)
                  SELECT company_id, id, 'inv-1', '1024', 1500000, 0 FROM projects WHERE id = $1`, [job.id]);
  await db.query(`INSERT INTO qb_invoices (company_id, project_id, qb_id, doc_number, total_cents, balance_cents)
                  SELECT company_id, id, 'inv-2', '1025', 500000, 500000 FROM projects WHERE id = $1`, [job.id]);
  const out = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body;
  const page = await (await app.request(`http://localhost/api/public/invoice/${out.link.split('#')[1]}`)).json();
  assert.deepEqual([page.totalCents, page.paidCents], [10000000, 1500000], 'paid in QuickBooks, so only the rest is due');
});

test('with several people at the client, the sender picks who gets the invoice', async () => {
  const { call, job, sent } = await setup({ mode: 'approval' });
  // The job's client ("Pat Client") has its own record; give it a main and a billing address and two contacts.
  const client = (await call('alice', 'GET', '/api/clients')).body.find((c) => c.name === 'Pat Client');
  assert.equal((await call('alice', 'PATCH', `/api/clients/${client.id}`, { name: 'Pat Client', email: 'office@client.example', billingEmail: 'billing@client.example' })).status, 200);
  await call('alice', 'POST', `/api/clients/${client.id}/contacts`, { name: 'Dana Ops', title: 'Operations', email: 'Dana@Client.example' });
  await call('alice', 'POST', `/api/clients/${client.id}/contacts`, { name: 'No Mail', title: '', email: '' });
  const people = (await call('alice', 'GET', `/api/projects/${job.id}/recipients`)).body;
  assert.deepEqual(people.map((r) => [r.email, r.what]), [['billing@client.example', 'Billing'], ['office@client.example', 'Client'], ['pat@client.example', 'Client'], ['dana@client.example', 'Operations']], 'one entry per address, billing first');
  // The client's PM and the job's project coordinator are on the list too (owner, 2026-12-16).
  await call('alice', 'PATCH', `/api/projects/${job.id}`, { clientPm: 'Paula PM', clientPmEmail: 'paula@client.example', coordinatorName: 'Eddie Sample' });
  const pc = (await call('alice', 'GET', `/api/projects/${job.id}`)).body.coordinatorId;
  assert.equal((await call('alice', 'PATCH', `/api/coordinators/${pc}`, { name: 'Eddie Sample', email: 'Eddie@HQ.example' })).status, 200);
  const withPmPc = (await call('alice', 'GET', `/api/projects/${job.id}/recipients`)).body;
  assert.deepEqual(withPmPc.slice(-2).map((r) => [r.name, r.email, r.what]), [['Paula PM', 'paula@client.example', 'Client PM'], ['Eddie Sample', 'eddie@hq.example', 'Project coordinator']], 'the client PM and the project coordinator');
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/recipients`)).status, 403, 'crew never see client billing contacts');
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/recipients`)).status, 404);

  sent.length = 0;
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/invoice`, { to: ['stranger@elsewhere.example'] })).status, 400, 'only the client’s own people can be picked');
  assert.equal(sent.length, 0);
  const out = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`, { to: ['dana@client.example', 'office@client.example'] })).body;
  assert.equal(out.emailed, true);
  assert.deepEqual(sent.map((m) => m.to[0]).sort(), ['dana@client.example', 'office@client.example'], 'one e-mail to each person picked, none to billing');
  assert.equal(out.invoice.sentTo, 'dana@client.example, office@client.example');
  // Nobody picked: it goes where it always did, the billing address.
  sent.length = 0;
  await call('alice', 'POST', `/api/projects/${job.id}/invoice`);
  assert.deepEqual(sent.map((m) => m.to[0]), ['billing@client.example']);
});

test('a payment line added after the whole job was invoiced starts billed; a change order added later does not', async () => {
  const { call, job } = await setup({ mode: 'approval' });
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).status, 200);
  const line = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Contract', amountCents: 500000 })).body;
  assert.match(line.billedOn ?? '', /^\d{4}-\d{2}-\d{2}$/, 'on the invoice already sent, so billed');
  const co = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Extra outlet', amountCents: 25000, changeOrder: true })).body;
  assert.equal(co.billedOn, null, 'a later change order was not on that invoice');
});

test('a payment confirmation goes to the people picked, only from the job\'s own list, with the balance left', async () => {
  const { call, job, sent } = await setup({ mode: 'approval' });
  const people = (await call('alice', 'GET', `/api/projects/${job.id}/recipients`)).body;
  assert.ok(people.length >= 1);
  sent.length = 0;
  const bad = await call('alice', 'POST', `/api/projects/${job.id}/payment-receipt`, { to: ['stranger@elsewhere.example'], amountCents: 100000, receivedOn: '2026-12-11', method: 'check', reference: '1030' });
  assert.equal(bad.status, 400);
  assert.equal(sent.length, 0, 'nothing to a stranger');
  assert.equal((await call('carl', 'POST', `/api/projects/${job.id}/payment-receipt`, { to: [people[0].email], amountCents: 100000, receivedOn: '2026-12-11', method: 'check' })).status, 403, 'crew cannot');
  const ok = await call('alice', 'POST', `/api/projects/${job.id}/payment-receipt`, { to: [people[0].email], amountCents: 100000, receivedOn: '2026-12-11', method: 'check', reference: '1030' });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.emailed, sent.length, sent[0].to[0]], [1, 1, people[0].email]);
  assert.match(sent[0].subject, /Payment received for .*: \$1,000\.00/);
  assert.match(sent[0].text, /received your payment of \$1,000\.00 .* on Dec 11, 2026 \(Check #1030\)/);
  assert.match(sent[0].text, /Remaining balance on this job: \$|paid in full/);
});

test('the due date: chosen when sending, from the client\'s terms by default, on the page and in the e-mail', async () => {
  const { call, app, job, sent } = await setup({ mode: 'approval' });
  assert.deepEqual(['Net 30', 'net15', 'Due on receipt', 'COD', ''].map(termsDays), [30, 15, 0, null, null]);
  const today = pacificToday();
  const plus = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  // A client with no terms: the panel starts at today ("Due on receipt").
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/invoice-due`)).body.dueOn, today);
  // A client with Net 30 terms: the panel starts 30 days out.
  const clientId = (await call('alice', 'GET', `/api/projects/${job.id}`)).body.clientId;
  assert.equal((await call('alice', 'PATCH', `/api/clients/${clientId}`, { paymentTerms: 'Net 30' })).status, 200);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/invoice-due`)).body.dueOn, plus(30));
  // Out of range or not a date: refused, nothing sent.
  for (const dueOn of [plus(-1), plus(400), 'soon', 5]) {
    assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/invoice`, { dueOn })).body.error, 'invalid_due_date', String(dueOn));
  }
  // Sent with a date picked: kept, on the page and in the e-mail.
  const out = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`, { dueOn: plus(15) })).body;
  assert.equal(out.invoice.dueOn, plus(15));
  const page = await (await app.request(`http://localhost/api/public/invoice/${out.link.split('#')[1]}`)).json();
  assert.equal(page.dueOn, plus(15));
  const words = new Date(`${plus(15)}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  assert.ok(JSON.stringify(sent.at(-1)).includes(`Due ${words}`), 'the e-mail says when it is due');
  // Sent again without a date: it keeps the one it had.
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body.invoice.dueOn, plus(15));
});

test('an invoice link keeps the same address, works 60 days from the last send, also once paid, and can be cancelled', async () => {
  const { db, call, app, job } = await setup({ mode: 'approval' });
  const page = (link) => app.request(`http://localhost/api/public/invoice/${link.split('#')[1]}`);
  const first = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body;
  assert.equal((await page(first.link)).status, 200);
  let mine = (await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body.find((i) => i.id === first.invoice.id);
  assert.equal(mine.linkLive, true);
  // Sent again: the very same link, still working (owner, 2026-12-20: "The invoice link should not change").
  const resent = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body;
  assert.equal(resent.invoice.id, first.invoice.id);
  assert.equal(resent.link, first.link, 'the same link on every send');
  assert.equal((await page(first.link)).status, 200);
  // Cancelled: the link stops at once; only money editors can cancel; a cancelled link cannot be cancelled again.
  assert.equal((await call('pam', 'POST', `/api/invoices/${first.invoice.id}/cancel-link`)).status, 403);
  assert.equal((await call('alice', 'POST', `/api/invoices/${first.invoice.id}/cancel-link`)).status, 200);
  assert.equal((await page(first.link)).status, 404);
  assert.equal((await call('alice', 'POST', `/api/invoices/${first.invoice.id}/cancel-link`)).status, 404);
  mine = (await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body.find((i) => i.id === first.invoice.id);
  assert.equal(mine.linkLive, false);
  // Sending again brings the same link back.
  const again = (await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).body;
  assert.equal(again.link, first.link);
  assert.equal((await page(again.link)).status, 200);
  // Paid in full: the link still opens and shows the paid figures (the page stamps it Paid in Full).
  await withSystem(db, (sys) => sys.query('UPDATE project_payments SET paid_cents = amount_cents, received_on = CURRENT_DATE WHERE project_id = $1', [job.id]));
  const paid = await page(again.link);
  assert.equal(paid.status, 200);
  const paidBody = await paid.json();
  assert.ok(paidBody.totalCents > 0 && paidBody.paidCents >= paidBody.totalCents, 'paid in full shows as paid');
  // 59 days on it still works; past 60 days from the last send it has expired, and a new send restarts the 60 days.
  await withSystem(db, (sys) => sys.query("UPDATE invoices SET sent_at = now() - interval '59 days' WHERE id = $1", [again.invoice.id]));
  assert.equal((await page(again.link)).status, 200, 'still works 59 days on');
  await withSystem(db, (sys) => sys.query("UPDATE invoices SET sent_at = now() - interval '61 days' WHERE id = $1", [again.invoice.id]));
  const old = await page(again.link);
  assert.equal(old.status, 410);
  assert.match((await old.json()).message, /expired/);
  mine = (await call('alice', 'GET', `/api/projects/${job.id}/invoices`)).body.find((i) => i.id === first.invoice.id);
  assert.equal(mine.linkLive, false, 'an expired link shows as ended');
  // The company's own view (View invoice): still opens once paid and after its link was cancelled; crew and other
  // companies cannot read it.
  const own = await call('alice', 'GET', `/api/invoices/${again.invoice.id}`);
  assert.equal(own.status, 200);
  assert.equal(own.body.number, again.invoice.number);
  assert.equal(own.body.projectId, job.id, 'the page knows its job, for the way back');
  assert.ok(own.body.totalCents > 0 && own.body.paidCents >= own.body.totalCents, 'paid in full shows as paid');
  assert.equal((await call('alice', 'GET', `/api/invoices/${first.invoice.id}`)).status, 200, 'a cancelled link\'s invoice still opens');
  assert.equal((await call('carl', 'GET', `/api/invoices/${again.invoice.id}`)).status, 403, 'crew cannot read invoices');
  assert.equal((await call('bob', 'GET', `/api/invoices/${again.invoice.id}`)).status, 404, 'another company cannot read it');
  assert.equal(JSON.stringify(own.body).includes('token'), false, 'no link secret in the answer');
});

test('a whole-job invoice on a job whose lines are only change orders bills the base contract too', async () => {
  const { call } = await setup({ mode: 'approval' });
  // Little Caesars 0003 (owner, 2026-12-24): a contract with no payment lines but its change order.
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars - 0003', clientName: 'Pat Client', clientEmail: 'pat@client.example' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1463700, paymentStatusId: null });
  await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'CO1 items', amountCents: 170772, changeOrder: true });
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/invoice`)).status, 200);
  const lines = (await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body;
  assert.deepEqual(lines.map((l) => [l.title, l.amountCents, Boolean(l.billedOn)]), [['Contract', 1463700, true], ['CO1 items', 170772, true]], 'the base contract is a billed line, first');
  // Sending again adds nothing more.
  await call('alice', 'POST', `/api/projects/${job.id}/invoice`);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/payments`)).body.length, 2);
});
