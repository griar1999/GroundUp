// tests/projects.test.mjs
// Phase 2 checks for the job board (src/services/projects.js, /api/projects,
// db/migrations/0007_projects.sql): creating and editing jobs and checklist
// items, who may change them, and that one company can never see, change or
// point at another company's jobs, tasks or phase labels. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { withTenant } from '../src/db/tenant.js';

async function setup() {
  const db = await freshDb();
  const sessions = { alice: person('alice'), bob: person('bob'), dana: person('dana') };
  const { call } = testApp(db, sessions);
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  // Dana is crew at Alpha.
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'dana@example.com', role: 'crew' })).body;
  await call('dana', 'POST', '/api/invitations/accept', { token: inv.token });
  const phases = async (user) => (await call(user, 'GET', '/api/settings/statuses')).body.filter((s) => s.kind === 'phase');
  const ctxFor = async (user) => {
    const me = (await call(user, 'GET', '/api/me')).body;
    return { companyId: me.current.companyId, userId: me.user.id, role: me.current.role, permissions: me.current.permissions };
  };
  return { db, call, phases, ctxFor };
}

test('a job can be created, edited, given checklist items and archived', async () => {
  const { call, phases } = await setup();
  const [permits, , construction] = await phases('alice');

  const made = await call('alice', 'POST', '/api/projects', {
    name: '  Maple St. Remodel ', jobNumber: '24-017', clientName: 'G Riar', address: '12 Maple St', state: 'CA', zip: '93311',
    phaseId: permits.id, startDate: '2026-03-03', endDate: '2026-05-15', notes: 'Kitchen and bath',
  });
  assert.equal(made.status, 200);
  assert.equal(made.body.name, 'Maple St. Remodel');
  // Contact details for the client and their project manager.
  const contact = await call('alice', 'PATCH', `/api/projects/${made.body.id}`, { clientPhone: '(661) 555-0100', clientEmail: 'g@example.com', clientPmEmail: 'pm@example.com' });
  assert.deepEqual([contact.body.clientPhone, contact.body.clientEmail, contact.body.clientPmEmail], ['(661) 555-0100', 'g@example.com', 'pm@example.com']);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${made.body.id}`, { clientEmail: 'not an email' })).status, 400);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${made.body.id}`, { clientEmail: '' })).body.clientEmail, '');
  // Spaces inside a name are kept; only the ends are trimmed.
  assert.deepEqual([made.body.clientName, made.body.state, made.body.zip], ['G Riar', 'CA', '93311']);
  // Dates come back exactly as entered, with no time-zone shift.
  assert.equal(made.body.startDate, '2026-03-03');
  // The awarded day is separate from the construction date and can be set, checked and cleared.
  const award = (awardedOn) => call('alice', 'PATCH', `/api/projects/${made.body.id}`, { awardedOn });
  assert.equal((await award('2026-01-15')).body.awardedOn, '2026-01-15');
  assert.equal((await award('01/15/2026')).status, 400);
  assert.equal((await award(null)).body.awardedOn, null);
  assert.equal(made.body.endDate, '2026-05-15');
  assert.equal(made.body.archived, false);
  const id = made.body.id;

  const t1 = (await call('alice', 'POST', `/api/projects/${id}/tasks`, { title: 'Order cabinets', dueDate: '2026-03-10', dueTime: '07:00' })).body;
  const t2 = (await call('alice', 'POST', `/api/projects/${id}/tasks`, { title: 'Rough plumbing' })).body;
  assert.equal(t1.dueDate, '2026-03-10');
  assert.equal(t1.dueTime, '07:00');
  // A day needs a time of day: crew plan around it.
  assert.equal((await call('alice', 'POST', `/api/projects/${id}/tasks`, { title: 'No time', dueDate: '2026-03-10' })).body.error, 'time_required');
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${t1.id}`, { dueDate: '2026-03-11', dueTime: '25:00' })).status, 400);
  assert.equal(t2.sortOrder, t1.sortOrder + 1);
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${t1.id}`, { isDone: true })).body.isDone, true);
  // Ticking an item must not wipe its due date; null clears it on purpose.
  assert.equal((await call('alice', 'GET', `/api/projects/${id}`)).body.tasks.find((t) => t.id === t1.id).dueDate, '2026-03-10');
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${t1.id}`, { dueDate: null })).body.dueTime, null);

  const moved = await call('alice', 'PATCH', `/api/projects/${id}`, { phaseId: construction.id });
  assert.equal(moved.body.phaseId, construction.id);
  assert.equal(moved.body.name, 'Maple St. Remodel', 'fields that were not sent are left alone');

  const board = (await call('alice', 'GET', '/api/projects')).body;
  assert.equal(board.length, 1);
  // Two added here plus the company's five starter steps.
  assert.equal(board[0].taskCount, 3);
  assert.equal(board[0].doneCount, 1);

  assert.equal((await call('alice', 'DELETE', `/api/tasks/${t2.id}`)).status, 204);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${id}`, { archived: true })).body.archived, true);
  assert.equal((await call('alice', 'GET', '/api/projects')).body.length, 0, 'archived jobs leave the board');
  assert.equal((await call('alice', 'GET', '/api/projects?archived=1')).body.length, 1);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${id}`, { archived: false })).body.archived, false);

  const actions = (await call('alice', 'GET', '/api/audit')).body.map((a) => a.action);
  for (const action of ['project.created', 'project.updated', 'project.archived', 'project.restored']) assert.ok(actions.includes(action), action);
});

test('bad job details are refused with a clear reason', async () => {
  const { call, phases } = await setup();
  const post = (body) => call('alice', 'POST', '/api/projects', body);
  assert.equal((await post({ name: '   ' })).status, 400);
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ name: 'x'.repeat(121) })).status, 400);
  assert.equal((await post({ name: 'A', startDate: '03/03/2026' })).status, 400);
  assert.equal((await post({ name: 'A', startDate: '2026-02-31' })).status, 400, 'not a real day');
  assert.equal((await post({ name: 'A', startDate: '2026-05-01', endDate: '2026-04-01' })).status, 400);
  assert.equal((await post({ name: 'A', notes: 42 })).status, 400);
  // A payment label is not a phase.
  const payment = (await call('alice', 'GET', '/api/settings/statuses')).body.find((s) => s.kind === 'payment');
  assert.equal((await post({ name: 'A', phaseId: payment.id })).status, 400);
  assert.equal((await post({ name: 'A', phaseId: 'nope' })).status, 400);

  assert.equal((await post({ name: 'First', jobNumber: '24-001' })).status, 200);
  const dup = await post({ name: 'Second', jobNumber: '24-001' });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'job_number_exists');
  // Jobs without a number never clash with each other.
  assert.equal((await post({ name: 'Third' })).status, 200);
  assert.equal((await post({ name: 'Fourth' })).status, 200);

  const id = (await call('alice', 'GET', '/api/projects')).body[0].id;
  assert.equal((await call('alice', 'POST', `/api/projects/${id}/tasks`, { title: '' })).status, 400);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${id}`, { name: '' })).status, 400);
  assert.equal((await call('alice', 'GET', '/api/projects/not-an-id')).status, 404);
  assert.equal((await phases('alice')).length, 5);
});

test('crew can see jobs but cannot change them, in the API or in the database', async () => {
  const { db, call, ctxFor } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Oak Ave TI' })).body;
  const task = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Demo' })).body;

  assert.equal((await call('dana', 'GET', '/api/projects')).body.length, 1);
  assert.equal((await call('dana', 'GET', `/api/projects/${job.id}`)).body.tasks.length, 2);
  assert.equal((await call('dana', 'POST', '/api/projects', { name: 'Mine' })).status, 403);
  assert.equal((await call('dana', 'PATCH', `/api/projects/${job.id}`, { name: 'Changed' })).status, 403);
  assert.equal((await call('dana', 'POST', `/api/projects/${job.id}/tasks`, { title: 'X' })).status, 403);
  assert.equal((await call('dana', 'PATCH', `/api/tasks/${task.id}`, { isDone: true })).status, 403);
  assert.equal((await call('dana', 'DELETE', `/api/tasks/${task.id}`)).status, 403);

  // Even if the API check were missing, the database refuses.
  const ctx = await ctxFor('dana');
  await withTenant(db, ctx, async (tx) => {
    assert.equal((await tx.query("UPDATE projects SET name = 'Changed'")).affectedRows, 0);
    assert.equal((await tx.query('DELETE FROM project_tasks')).affectedRows, 0);
  });
  await assert.rejects(
    withTenant(db, ctx, (tx) => tx.query("INSERT INTO projects (company_id, name) VALUES ($1, 'Planted')", [ctx.companyId])),
    /row-level security/,
  );
  // Nobody can delete a job outright: it can only be archived.
  await assert.rejects(withTenant(db, await ctxFor('alice'), (tx) => tx.query('DELETE FROM projects')), /permission denied/);

  // An owner can grant one person the right to edit jobs.
  const dana = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'dana@example.com');
  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { grants: ['projects.edit'] })).status, 200);
  assert.equal((await call('dana', 'PATCH', `/api/tasks/${task.id}`, { isDone: true })).status, 200);
});

test('one company cannot see, change or point at another company\'s jobs', async () => {
  const { db, call, phases, ctxFor } = await setup();
  const alphaJob = (await call('alice', 'POST', '/api/projects', { name: 'Alpha job', jobNumber: '1' })).body;
  const alphaTask = (await call('alice', 'POST', `/api/projects/${alphaJob.id}/tasks`, { title: 'Alpha task' })).body;
  const [alphaPhase] = await phases('alice');

  assert.deepEqual((await call('bob', 'GET', '/api/projects')).body, []);
  assert.equal((await call('bob', 'GET', `/api/projects/${alphaJob.id}`)).status, 404);
  assert.equal((await call('bob', 'PATCH', `/api/projects/${alphaJob.id}`, { name: 'Hacked' })).status, 404);
  assert.equal((await call('bob', 'POST', `/api/projects/${alphaJob.id}/tasks`, { title: 'Planted' })).status, 404);
  assert.equal((await call('bob', 'PATCH', `/api/tasks/${alphaTask.id}`, { isDone: true })).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/tasks/${alphaTask.id}`)).status, 404);
  // Bob cannot use Alpha's phase label on his own job, and the same job
  // number in two companies is fine.
  assert.equal((await call('bob', 'POST', '/api/projects', { name: 'Beta job', phaseId: alphaPhase.id })).status, 400);
  assert.equal((await call('bob', 'POST', '/api/projects', { name: 'Beta job', jobNumber: '1' })).status, 200);

  // The database refuses the same things even with the service bypassed.
  const bob = await ctxFor('bob');
  await withTenant(db, bob, async (tx) => {
    assert.equal((await tx.query('SELECT * FROM projects')).rows.length, 1);
    // Bob sees only his own job's starter steps, none of Alpha's tasks.
    assert.equal((await tx.query('SELECT * FROM project_tasks WHERE project_id <> (SELECT id FROM projects)')).rows.length, 0);
  });
  await assert.rejects(
    withTenant(db, bob, (tx) => tx.query('INSERT INTO project_tasks (company_id, project_id, title) VALUES ($1, $2, $3)', [bob.companyId, alphaJob.id, 'Planted'])),
    /foreign key/,
  );
  await assert.rejects(
    withTenant(db, bob, (tx) => tx.query('UPDATE projects SET phase_id = $1', [alphaPhase.id])),
    /foreign key/,
  );
  assert.equal((await call('alice', 'GET', `/api/projects/${alphaJob.id}`)).body.name, 'Alpha job');
});

test('deleting a phase label leaves its jobs on the board with no phase', async () => {
  const { call, phases } = await setup();
  const [phase] = await phases('alice');
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Keeps going', phaseId: phase.id })).body;
  assert.equal((await call('alice', 'DELETE', `/api/settings/statuses/${phase.id}`)).status, 204);
  const after = (await call('alice', 'GET', `/api/projects/${job.id}`)).body;
  assert.equal(after.phaseId, null);
  assert.equal(after.name, 'Keeps going');
});

test('job money is owner-only until granted, exact to the cent, and never crosses companies', async () => {
  const { db, call, ctxFor } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Maple' })).body;
  const statuses = (await call('alice', 'GET', '/api/settings/statuses')).body;
  const paid = statuses.find((s) => s.kind === 'payment' && s.label === '50% Received');
  const phase = statuses.find((s) => s.kind === 'phase');

  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}/money`)).body, { projectId: job.id, contractAmountCents: null, paymentStatusId: null });
  const saved = await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 12500050, paymentStatusId: paid.id });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.contractAmountCents, 12500050);
  assert.equal((await call('alice', 'GET', '/api/project-money')).body.length, 1);
  // Clearing the amount is allowed and is not the same as zero.
  assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: null, paymentStatusId: paid.id })).body.contractAmountCents, null);
  assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 0 })).body.contractAmountCents, 0);

  for (const bad of [{ contractAmountCents: 10.5 }, { contractAmountCents: -1 }, { contractAmountCents: '100' }, { contractAmountCents: 1e12 }, { paymentStatusId: phase.id }, { paymentStatusId: 'nope' }]) {
    assert.equal((await call('alice', 'PUT', `/api/projects/${job.id}/money`, bad)).status, 400, JSON.stringify(bad));
  }
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 500000, paymentStatusId: paid.id });

  // Crew see the job but none of its money, through any door.
  assert.equal((await call('dana', 'GET', `/api/projects/${job.id}`)).status, 200);
  assert.ok(!JSON.stringify((await call('dana', 'GET', `/api/projects/${job.id}`)).body).includes('500000'));
  assert.ok(!JSON.stringify((await call('dana', 'GET', '/api/projects')).body).includes('500000'));
  assert.equal((await call('dana', 'GET', `/api/projects/${job.id}/money`)).status, 403);
  assert.equal((await call('dana', 'GET', '/api/project-money')).status, 403);
  assert.equal((await call('dana', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1 })).status, 403);
  const danaCtx = await ctxFor('dana');
  await withTenant(db, danaCtx, async (tx) => {
    assert.equal((await tx.query('SELECT * FROM project_money')).rows.length, 0);
    assert.equal((await tx.query('UPDATE project_money SET contract_amount_cents = 1')).affectedRows, 0);
  });

  // "See financials" lets a person read but not change; "edit" lets them change.
  const dana = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'dana@example.com');
  await call('alice', 'PATCH', `/api/members/${dana.id}`, { grants: ['financials.view'] });
  assert.equal((await call('dana', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents, 500000);
  assert.equal((await call('dana', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1 })).status, 403);
  await assert.rejects(
    withTenant(db, await ctxFor('dana'), (tx) => tx.query('INSERT INTO project_money (project_id, company_id) VALUES ($1, $2)', [job.id, danaCtx.companyId])),
    /row-level security|duplicate key/,
  );

  // Another company's owner cannot read or write it, or reuse its labels.
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/money`)).status, 404);
  assert.equal((await call('bob', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1 })).status, 404);
  assert.deepEqual((await call('bob', 'GET', '/api/project-money')).body, []);
  const bobJob = (await call('bob', 'POST', '/api/projects', { name: 'Beta job' })).body;
  assert.equal((await call('bob', 'PUT', `/api/projects/${bobJob.id}/money`, { paymentStatusId: paid.id })).status, 400);

  const log = (await call('alice', 'GET', '/api/audit')).body.filter((a) => a.action === 'project.money_updated');
  assert.ok(log.length >= 1);
  assert.ok(!JSON.stringify(log).includes('500000'), 'amounts are not copied into the audit log');
});

test('jobs sit in board groups and carry type, city, client PM, signature and walk-through', async () => {
  const { call } = await setup();
  const labels = (await call('alice', 'GET', '/api/settings/statuses')).body;
  const of = (kind) => labels.filter((l) => l.kind === kind);
  assert.deepEqual(of('group').map((g) => g.label), ['Bidding', 'Awarded / In Progress', 'Almost Done', 'Completed']);
  assert.ok(of('type').length >= 2);

  const job = await call('alice', 'POST', '/api/projects', {
    name: 'UPS 6626', groupId: of('group')[0].id, typeId: of('type')[1].id, signatureStatusId: of('signature')[0].id,
    city: 'Los Angeles, CA', clientPm: 'E. Example', walkthroughDate: '2027-01-20',
  });
  assert.equal(job.status, 200);
  assert.equal(job.body.groupId, of('group')[0].id);
  assert.equal(job.body.city, 'Los Angeles, CA');
  assert.equal(job.body.clientPm, 'E. Example');
  assert.equal(job.body.walkthroughDate, '2027-01-20');

  // A label of the wrong kind is refused for each field.
  const phase = of('phase')[0];
  for (const field of ['groupId', 'typeId', 'signatureStatusId']) {
    assert.equal((await call('alice', 'PATCH', `/api/projects/${job.body.id}`, { [field]: phase.id })).status, 400, field);
  }
  // Another company's group cannot be used.
  const bobGroup = (await call('bob', 'GET', '/api/settings/statuses')).body.find((l) => l.kind === 'group');
  assert.equal((await call('alice', 'PATCH', `/api/projects/${job.body.id}`, { groupId: bobGroup.id })).status, 400);

  // Moving a job to another group, and removing a group, both keep the job.
  const moved = await call('alice', 'PATCH', `/api/projects/${job.body.id}`, { groupId: of('group')[1].id });
  assert.equal(moved.body.groupId, of('group')[1].id);
  assert.equal((await call('alice', 'DELETE', `/api/settings/statuses/${of('group')[1].id}`)).status, 204);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.body.id}`)).body.groupId, null);
  // Owners and office can add their own groups and job types.
  assert.equal((await call('alice', 'POST', '/api/settings/statuses', { kind: 'group', label: 'On Hold' })).status, 200);
  assert.equal((await call('alice', 'POST', '/api/settings/statuses', { kind: 'type', label: 'Tenant Improvement' })).status, 200);
});

test('a new job starts with the company\'s starter steps, and the board says what is next', async () => {
  const { call } = await setup();
  const steps = (await call('alice', 'GET', '/api/settings/statuses')).body.filter((l) => l.kind === 'step');
  // A new company starts with a single starter step and writes its own.
  assert.deepEqual(steps.map((s) => s.label), ['Construction start']);
  // The company can write its own steps; the next job uses them.
  assert.equal((await call('alice', 'POST', '/api/settings/statuses', { kind: 'step', label: 'Final inspection' })).status, 200);
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  assert.deepEqual(job.tasks.map((t) => t.title), [...steps.map((s) => s.label), 'Final inspection']);
  assert.ok(job.tasks.every((t) => !t.isDone && t.dueDate === null));

  // "Next" is the earliest dated step that is not done.
  assert.equal((await call('alice', 'GET', '/api/projects')).body[0].nextTitle, null);
  await call('alice', 'PATCH', `/api/tasks/${job.tasks[1].id}`, { dueDate: '2027-01-07', dueTime: '06:00' });
  await call('alice', 'PATCH', `/api/tasks/${job.tasks[0].id}`, { dueDate: '2026-12-01', dueTime: '13:30' });
  let card = (await call('alice', 'GET', '/api/projects')).body[0];
  assert.deepEqual([card.nextTitle, card.nextDue, card.nextTime], [job.tasks[0].title, '2026-12-01', '13:30']);
  await call('alice', 'PATCH', `/api/tasks/${job.tasks[0].id}`, { isDone: true });
  card = (await call('alice', 'GET', '/api/projects')).body[0];
  assert.deepEqual([card.nextTitle, card.nextDue], [job.tasks[1].title, '2027-01-07']);
});

test('payment milestones are each company\'s own, and fill in a job\'s payments exactly', async () => {
  const { db, call, ctxFor } = await setup();
  // Nothing is built in: a new company has no milestones.
  assert.deepEqual((await call('alice', 'GET', '/api/settings/milestones')).body, []);
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  const fill = () => call('alice', 'POST', `/api/projects/${job.id}/payments/from-milestones`);
  assert.equal((await fill()).body.error, 'contract_required');
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 11009500 });
  assert.equal((await fill()).body.error, 'no_milestones');

  for (const [label, percent] of [['On award', 15], ['Midway', 35], ['Substantial completion', 40], ['Final', 10]]) {
    assert.equal((await call('alice', 'POST', '/api/settings/milestones', { label, percent })).status, 200);
  }
  for (const bad of [0, -5, 101, 33.333, '15', null]) {
    assert.equal((await call('alice', 'POST', '/api/settings/milestones', { label: 'Bad', percent: bad })).status, 400, String(bad));
  }
  const payments = (await fill()).body;
  assert.deepEqual(payments.map((p) => p.amountCents), [1651425, 3853325, 4403800, 1100950]);
  assert.equal(payments.reduce((sum, p) => sum + p.amountCents, 0), 11009500, 'the bills add up to the contract, to the cent');
  assert.equal(payments[0].title, 'On award (15%)');
  assert.equal((await fill()).status, 409, 'never filled in twice');

  // A job that already has change orders (owner, 2026-12-13): the milestones still fill in, split the contract as
  // signed (not the change orders, which bill on their own lines), and list above the change orders.
  const coJob = (await call('alice', 'POST', '/api/projects', { name: 'UPS 7000' })).body;
  await call('alice', 'PUT', `/api/projects/${coJob.id}/money`, { contractAmountCents: 1000000 });
  await call('alice', 'POST', `/api/projects/${coJob.id}/costs`, { description: 'Extra outlet', amountCents: 40000, changeOrder: { name: 'CO 1 - Extra outlet' } });
  const withCo = await call('alice', 'POST', `/api/projects/${coJob.id}/payments/from-milestones`);
  assert.equal(withCo.status, 200, JSON.stringify(withCo.body));
  const own = withCo.body.filter((p) => !p.isChangeOrder);
  assert.deepEqual(own.map((p) => p.amountCents), [150000, 350000, 400000, 100000], 'split from the $10,000 contract, not $10,400');
  assert.deepEqual(withCo.body.map((p) => p.isChangeOrder), [false, false, false, false, true], 'milestones first, then the change order');
  assert.equal((await call('alice', 'POST', `/api/projects/${coJob.id}/payments/from-milestones`)).status, 409, 'still never twice');

  // A job that already has lines (as UPS 6626: a paid deposit and an unbilled "Balance"): the person chooses which
  // unbilled lines the milestones replace; paid lines stay; a milestone already on the job is not added again.
  const mid = (await call('alice', 'POST', '/api/projects', { name: 'UPS 7100' })).body;
  const to = `/api/projects/${mid.id}/payments`;
  await call('alice', 'PUT', `/api/projects/${mid.id}/money`, { contractAmountCents: 1000000 });
  const dep = (await call('alice', 'POST', to, { title: 'On award (15%)', amountCents: 150000 })).body;
  await call('alice', 'PATCH', `/api/payments/${dep.id}`, { receivedOn: '2026-08-31' });
  const bal = (await call('alice', 'POST', to, { title: 'Balance', amountCents: 850000 })).body;
  const again = (body) => call('alice', 'POST', `${to}/from-milestones`, body);
  assert.equal((await again()).status, 409, 'with lines, it asks what to replace');
  assert.equal((await again({ replaceIds: [dep.id] })).body.error, 'payment_in_use', 'a paid line is never removed');
  const filled = await again({ replaceIds: [bal.id] });
  assert.equal(filled.status, 200, JSON.stringify(filled.body));
  assert.deepEqual(filled.body.map((p) => [p.title, p.amountCents]), [['On award (15%)', 150000], ['Midway (35%)', 350000], ['Substantial completion (40%)', 400000], ['Final (10%)', 100000]], 'Balance replaced, deposit kept and not added twice');
  assert.equal((await again({ replaceIds: [] })).body.error, 'milestones_present');

  // Thirds: rounding must not lose or invent a cent.
  const bobJob = (await call('bob', 'POST', '/api/projects', { name: 'Beta job' })).body;
  await call('bob', 'PUT', `/api/projects/${bobJob.id}/money`, { contractAmountCents: 10000 });
  for (const percent of [33.33, 33.33, 33.34]) await call('bob', 'POST', '/api/settings/milestones', { label: `Third ${percent}`, percent });
  const thirds = (await call('bob', 'POST', `/api/projects/${bobJob.id}/payments/from-milestones`)).body;
  assert.deepEqual(thirds.map((p) => p.amountCents), [3333, 3333, 3334]);

  // Billed, then received; received implies billed, and un-billing clears received.
  const [first, second] = payments;
  assert.equal((await call('alice', 'PATCH', `/api/payments/${first.id}`, { billedOn: '2026-12-01' })).body.billedOn, '2026-12-01');
  const got = (await call('alice', 'PATCH', `/api/payments/${second.id}`, { receivedOn: '2026-12-03' })).body;
  assert.deepEqual([got.billedOn, got.receivedOn], ['2026-12-03', '2026-12-03']);
  const board = (await call('alice', 'GET', '/api/project-money')).body.find((m) => m.projectId === job.id);
  assert.deepEqual([board.receivedCents, board.waitingCents, board.waitingSince], [3853325, 1651425, '2026-12-01']);
  const undone = (await call('alice', 'PATCH', `/api/payments/${second.id}`, { billedOn: null })).body;
  assert.deepEqual([undone.billedOn, undone.receivedOn], [null, null]);
  assert.equal((await call('alice', 'PATCH', `/api/payments/${first.id}`, { billedOn: '2026-02-31' })).status, 400);

  // Costs, with who paid.
  const cost = (await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: 'Electrical permit', amountCents: 55983, paidBy: 'Elite', costDate: '2026-12-02' })).body;
  assert.deepEqual([cost.amountCents, cost.paidBy, cost.costDate], [55983, 'Elite', '2026-12-02']);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: '', amountCents: 1 })).status, 400);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: 'X', amountCents: 1.5 })).status, 400);

  // Crew see none of it, through the API or straight from the database.
  for (const [method, path] of [
    ['GET', `/api/projects/${job.id}/payments`], ['GET', `/api/projects/${job.id}/costs`], ['GET', '/api/settings/milestones'],
    ['POST', `/api/projects/${job.id}/payments`], ['POST', `/api/projects/${job.id}/costs`], ['POST', '/api/settings/milestones'],
    ['PATCH', `/api/payments/${first.id}`], ['DELETE', `/api/payments/${first.id}`], ['DELETE', `/api/costs/${cost.id}`], ['PATCH', `/api/costs/${cost.id}`],
  ]) {
    assert.equal((await call('dana', method, path, method === 'GET' ? undefined : {})).status, 403, `${method} ${path}`);
  }
  const dana = await ctxFor('dana');
  await withTenant(db, dana, async (tx) => {
    for (const table of ['project_payments', 'project_costs', 'payment_milestones']) {
      assert.equal((await tx.query(`SELECT * FROM ${table}`)).rows.length, 0, table);
      assert.equal((await tx.query(`DELETE FROM ${table}`)).affectedRows, 0, table);
    }
  });
  await assert.rejects(
    withTenant(db, dana, (tx) => tx.query('INSERT INTO project_costs (company_id, project_id, description, amount_cents) VALUES ($1, $2, $3, 1)', [dana.companyId, job.id, 'Planted'])),
    /row-level security/,
  );

  // Another company cannot read or touch them, or attach its own to this job.
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/payments`)).status, 404);
  assert.equal((await call('bob', 'POST', `/api/projects/${job.id}/costs`, { description: 'X', amountCents: 1 })).status, 404);
  assert.equal((await call('bob', 'PATCH', `/api/payments/${first.id}`, { receivedOn: '2026-12-03' })).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/costs/${cost.id}`)).status, 404);
  assert.equal((await call('bob', 'GET', '/api/settings/milestones')).body.length, 3);
  const bob = await ctxFor('bob');
  await assert.rejects(
    withTenant(db, bob, (tx) => tx.query('INSERT INTO project_payments (company_id, project_id, title, amount_cents) VALUES ($1, $2, $3, 1)', [bob.companyId, job.id, 'Planted'])),
    /foreign key|row-level security/,
  );

  assert.equal((await call('alice', 'DELETE', `/api/payments/${first.id}`)).status, 204);
  assert.equal((await call('alice', 'DELETE', `/api/costs/${cost.id}`)).status, 204);
  const log = JSON.stringify((await call('alice', 'GET', '/api/audit')).body);
  assert.ok(log.includes('project.cost_added') && !log.includes('55983'), 'amounts are not copied into the audit log');
});

test('a crew member can be limited to assigned jobs, in the API and in the database', async () => {
  const { db, call, ctxFor } = await setup();
  const one = (await call('alice', 'POST', '/api/projects', { name: 'Job one', address: '1 First St', clientPm: 'Sam', clientPmPhone: '555-0100' })).body;
  const two = (await call('alice', 'POST', '/api/projects', { name: 'Job two' })).body;
  await call('alice', 'PATCH', `/api/tasks/${one.tasks[0].id}`, { dueDate: '2027-01-07', dueTime: '07:00' });
  await call('alice', 'PATCH', `/api/tasks/${two.tasks[0].id}`, { dueDate: '2027-01-08', dueTime: '06:00' });

  // By default crew see every job.
  assert.equal((await call('dana', 'GET', '/api/projects')).body.length, 2);

  // The owner limits Dana to her own jobs: she now sees none until assigned.
  const dana = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'dana@example.com');
  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { jobScope: 'everything' })).status, 400);
  assert.equal((await call('alice', 'PATCH', `/api/members/${dana.id}`, { jobScope: 'assigned' })).body.jobScope, 'assigned');
  assert.deepEqual((await call('dana', 'GET', '/api/projects')).body, []);
  assert.deepEqual((await call('dana', 'GET', '/api/schedule')).body, []);
  assert.equal((await call('dana', 'GET', `/api/projects/${one.id}`)).status, 404);

  assert.equal((await call('alice', 'PUT', `/api/projects/${one.id}/crew/${dana.userId}`)).status, 204);
  assert.deepEqual((await call('dana', 'GET', '/api/projects')).body.map((j) => j.name), ['Job one']);
  const schedule = (await call('dana', 'GET', '/api/schedule')).body;
  assert.deepEqual(schedule.map((s) => [s.projectName, s.dueDate, s.dueTime, s.address, s.clientPmPhone]), [['Job one', '2027-01-07', '07:00', '1 First St', '555-0100']]);
  assert.equal((await call('dana', 'GET', `/api/projects/${two.id}`)).status, 404);
  assert.equal((await call('dana', 'GET', `/api/projects/${two.id}/crew`)).status, 404);

  // The database holds the line by itself.
  const ctx = { ...(await ctxFor('dana')), jobScope: 'assigned' };
  await withTenant(db, ctx, async (tx) => {
    assert.deepEqual((await tx.query('SELECT name FROM projects')).rows, [{ name: 'Job one' }]);
    assert.equal((await tx.query('SELECT DISTINCT project_id FROM project_tasks')).rows.length, 1);
    assert.equal((await tx.query('SELECT * FROM project_assignments')).rows.length, 1);
  });
  // Crew cannot put themselves on a job.
  assert.equal((await call('dana', 'PUT', `/api/projects/${two.id}/crew/${dana.userId}`)).status, 403);
  await assert.rejects(
    withTenant(db, ctx, (tx) => tx.query('INSERT INTO project_assignments (company_id, project_id, user_id) VALUES ($1, $2, $3)', [ctx.companyId, two.id, ctx.userId])),
    /row-level security/,
  );

  // The crew list shows who is on the job; another company's person cannot be added.
  const crew = (await call('alice', 'GET', `/api/projects/${one.id}/crew`)).body;
  assert.deepEqual(crew.filter((c) => c.assigned).map((c) => c.userId), [dana.userId]);
  const bobId = (await call('bob', 'GET', '/api/me')).body.user.id;
  assert.equal((await call('alice', 'PUT', `/api/projects/${one.id}/crew/${bobId}`)).status, 404);
  assert.equal((await call('bob', 'PUT', `/api/projects/${one.id}/crew/${bobId}`)).status, 404);

  // Taking her off hides the job again; switching back to all jobs shows both.
  assert.equal((await call('alice', 'DELETE', `/api/projects/${one.id}/crew/${dana.userId}`)).status, 204);
  assert.deepEqual((await call('dana', 'GET', '/api/projects')).body, []);
  await call('alice', 'PATCH', `/api/members/${dana.id}`, { jobScope: 'all' });
  assert.equal((await call('dana', 'GET', '/api/projects')).body.length, 2);

  // The choice is made when inviting, and only ever limits crew.
  const sessions = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'eve@example.com', role: 'crew', jobScope: 'assigned' })).body;
  assert.equal(sessions.jobScope, 'assigned');
  assert.equal((await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pm@example.com', role: 'pm', jobScope: 'assigned' })).body.jobScope, 'all');
  // An owner marked "assigned" by mistake still sees everything.
  const aliceMember = (await call('alice', 'GET', '/api/members')).body.find((m) => m.email === 'alice@example.com');
  await call('alice', 'PATCH', `/api/members/${aliceMember.id}`, { jobScope: 'assigned' });
  assert.equal((await call('alice', 'GET', '/api/projects')).body.length, 2);
});

test('files clip to a step, payment or cost and are as visible as their line', async () => {
  const { db, call, ctxFor } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Job one' })).body;
  const other = (await call('alice', 'POST', '/api/projects', { name: 'Job two' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractCents: 1000000 });
  const payment = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Deposit', amountCents: 150000 })).body;
  const cost = (await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: 'Permit', amountCents: 25000 })).body;
  const step = job.tasks[0];
  const b64 = (text) => Buffer.from(text, 'latin1').toString('base64');
  const pdf = b64('%PDF-1.4 permit');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
  const attach = (user, ownerKind, ownerId, fileName, fileBase64, jobId = job.id) => call(user, 'POST', `/api/projects/${jobId}/attachments`, { ownerKind, ownerId, fileName, fileBase64 });

  const onStep = await attach('alice', 'task', step.id, 'permit.pdf', pdf);
  assert.equal(onStep.status, 200);
  assert.deepEqual([onStep.body.taskId, onStep.body.mime, onStep.body.fileName], [step.id, 'application/pdf', 'permit.pdf']);
  const onPayment = (await attach('alice', 'payment', payment.id, 'check.png', png)).body;
  assert.equal(onPayment.mime, 'image/png');
  const onCost = (await attach('alice', 'cost', cost.id, 'receipt.pdf', pdf)).body;

  // The type comes from the file itself, and other files are refused.
  assert.equal((await attach('alice', 'task', step.id, 'page.pdf', b64('<html><script>alert(1)</script>'))).body.error, 'invalid_attachment');
  assert.equal((await attach('alice', 'task', step.id, 'big.pdf', pdf + 'A'.repeat(7 * 1024 * 1024))).status, 400);
  // Excel and CSV are kept too, and always come back as a download.
  const xlsx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 1, 2]).toString('base64');
  const sheet = (await attach('alice', 'task', step.id, 'takeoff.xlsx', xlsx)).body;
  assert.equal(sheet.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const csv = (await attach('alice', 'task', step.id, 'Bid.CSV', b64('item,qty\nstuds,40\n'))).body;
  assert.equal(csv.mime, 'text/csv');
  const got = await call('alice', 'GET', `/api/attachments/${csv.id}/file`);
  assert.match(got.headers.get('content-disposition'), /^attachment; filename="Bid.CSV"$/);
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  // A zip or a program renamed to look like a spreadsheet is refused.
  assert.equal((await attach('alice', 'task', step.id, 'tool.zip', xlsx)).status, 400);
  assert.equal((await attach('alice', 'task', step.id, 'fake.xlsx', b64('MZ program'))).status, 400);
  assert.equal((await attach('alice', 'task', step.id, 'fake.csv', Buffer.from([0x4d, 0x5a, 0, 0, 1]).toString('base64'))).status, 400);
  for (const id of [sheet.id, csv.id]) await call('alice', 'DELETE', `/api/attachments/${id}`);

  // The line must belong to the job named, and to a real kind of line.
  assert.equal((await attach('alice', 'task', step.id, 'x.pdf', pdf, other.id)).status, 404);
  assert.equal((await attach('alice', 'job', step.id, 'x.pdf', pdf)).status, 400);

  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/attachments`)).body.length, 3);
  // Crew see the step's file, never the money files, and cannot add or remove.
  const crewList = (await call('dana', 'GET', `/api/projects/${job.id}/attachments`)).body;
  assert.deepEqual(crewList.map((a) => a.id), [onStep.body.id]);
  const opened = await call('dana', 'GET', `/api/attachments/${onStep.body.id}/file`);
  assert.deepEqual([opened.status, opened.body, opened.headers.get('content-type'), opened.headers.get('x-content-type-options')], [200, '%PDF-1.4 permit', 'application/pdf', 'nosniff']);
  assert.equal((await call('dana', 'GET', `/api/attachments/${onPayment.id}/file`)).status, 404);
  assert.equal((await call('dana', 'GET', `/api/attachments/${onCost.id}/file`)).status, 404);
  assert.equal((await attach('dana', 'task', step.id, 'x.pdf', pdf)).status, 403);
  assert.equal((await attach('dana', 'payment', payment.id, 'x.pdf', pdf)).status, 403);
  assert.equal((await call('dana', 'DELETE', `/api/attachments/${onStep.body.id}`)).status, 404);
  const ctx = await ctxFor('dana');
  await withTenant(db, { ...ctx, jobScope: 'all' }, async (tx) => {
    assert.equal((await tx.query('SELECT id FROM attachments')).rows.length, 1);
  });
  await assert.rejects(
    withTenant(db, { ...ctx, jobScope: 'all' }, (tx) => tx.query(
      "INSERT INTO attachments (company_id, project_id, task_id, file_name, mime, size_bytes, file_base64) VALUES ($1, $2, $3, 'x.pdf', 'application/pdf', 1, 'JQ==')",
      [ctx.companyId, job.id, step.id])),
    /row-level security/,
  );
  // A crew member limited to assigned jobs loses the file with the job.
  await withTenant(db, { ...ctx, jobScope: 'assigned' }, async (tx) => {
    assert.equal((await tx.query('SELECT id FROM attachments')).rows.length, 0);
  });
  // Another company sees nothing and cannot open the file.
  assert.equal((await call('bob', 'GET', `/api/attachments/${onStep.body.id}/file`)).status, 404);
  assert.equal((await call('bob', 'GET', `/api/projects/${job.id}/attachments`)).status, 404);

  // Removing a file, and removing a line takes its files with it.
  assert.equal((await call('alice', 'DELETE', `/api/attachments/${onPayment.id}`)).status, 204);
  assert.equal((await call('alice', 'DELETE', `/api/costs/${cost.id}`)).status, 204);
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}/attachments`)).body.map((a) => a.id), [onStep.body.id]);
});

test('the queue order of the board is saved per company and only by people who may edit jobs', async () => {
  const { call } = await setup();
  const make = async (user, name) => (await call(user, 'POST', '/api/projects', { name })).body.id;
  const a = await make('alice', 'A job');
  const b = await make('alice', 'B job');
  const c = await make('alice', 'C job');
  const other = await make('bob', 'Beta job');
  const order = async (user) => (await call(user, 'GET', '/api/projects')).body.map((p) => p.id);

  assert.equal((await call('alice', 'PUT', '/api/projects/order', { ids: [c, a, b] })).status, 200);
  assert.deepEqual(await order('alice'), [c, a, b]);
  // Crew can read the board but not rearrange it.
  assert.equal((await call('dana', 'PUT', '/api/projects/order', { ids: [a, b, c] })).status, 403);
  // Another company's job in the list is ignored: row-level security hides it.
  assert.equal((await call('alice', 'PUT', '/api/projects/order', { ids: [other, b, a, c] })).status, 200);
  assert.deepEqual(await order('alice'), [b, a, c]);
  assert.deepEqual(await order('bob'), [other]);
  // Bad input is refused rather than half applied.
  assert.equal((await call('alice', 'PUT', '/api/projects/order', { ids: ['nope'] })).status, 400);
  assert.equal((await call('alice', 'PUT', '/api/projects/order', { ids: [a, a] })).status, 400);
  assert.deepEqual(await order('alice'), [b, a, c]);
});

test('an order step carries an order status, and delivered ticks it', async () => {
  const { call } = await setup();
  const id = (await call('alice', 'POST', '/api/projects', { name: 'Store build' })).body.id;
  const floor = (await call('alice', 'POST', `/api/projects/${id}/tasks`, { title: 'Floor Schedule' })).body;
  const change = (await call('alice', 'POST', `/api/projects/${id}/tasks`, { title: 'Change Order' })).body;
  // Orders and deliveries are told from the title; a change order is not one.
  assert.deepEqual([floor.tracksOrder, floor.orderStatus, change.tracksOrder], [true, null, false]);
  const moving = (await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { orderStatus: 'in_transit' })).body;
  assert.deepEqual([moving.orderStatus, moving.isDone], ['in_transit', false]);
  const arrived = (await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { orderStatus: 'delivered' })).body;
  assert.deepEqual([arrived.orderStatus, arrived.isDone], ['delivered', true]);
  // Other changes leave the status alone; null clears it.
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { title: 'Floor Schedule' })).body.orderStatus, 'delivered');
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { orderStatus: null })).body.orderStatus, null);
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${floor.id}`, { orderStatus: 'lost' })).status, 400);
  // Crew cannot change it, and another company cannot reach the step.
  assert.equal((await call('dana', 'PATCH', `/api/tasks/${floor.id}`, { orderStatus: 'paid' })).status, 403);
  assert.equal((await call('bob', 'PATCH', `/api/tasks/${floor.id}`, { orderStatus: 'paid' })).status, 404);
});

test('a step can keep a day without a time only when that is said outright', async () => {
  const { call } = await setup();
  const id = (await call('alice', 'POST', '/api/projects', { name: 'Imported job' })).body.id;
  const step = (await call('alice', 'POST', `/api/projects/${id}/tasks`, { title: 'Approved Plans' })).body;
  // Leaving the time out is still refused: crew plan around a time of day.
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${step.id}`, { dueDate: '2026-01-29' })).body.error, 'time_required');
  // The board sends null for an imported step that has a day only.
  const dayOnly = (await call('alice', 'PATCH', `/api/tasks/${step.id}`, { title: 'Approved plans', dueDate: '2026-01-29', dueTime: null })).body;
  assert.deepEqual([dayOnly.title, dayOnly.dueDate, dayOnly.dueTime], ['Approved plans', '2026-01-29', null]);
  const timed = (await call('alice', 'PATCH', `/api/tasks/${step.id}`, { dueDate: '2026-01-30', dueTime: '07:30' })).body;
  assert.deepEqual([timed.dueDate, timed.dueTime], ['2026-01-30', '07:30']);
});

test('a cost marked as a change order also adds a billable line to Payments, both or neither', async () => {
  const { call } = await setup();
  const id = (await call('alice', 'POST', '/api/projects', { name: 'CO job' })).body.id;
  const body = { description: 'Extra outlet', amountCents: 40000, changeOrder: { name: 'CO 1 - Extra outlet' } };
  // No contract yet: the change order is refused and the cost is not saved either.
  assert.equal((await call('alice', 'POST', `/api/projects/${id}/costs`, body)).body.error, 'contract_required');
  assert.equal((await call('alice', 'GET', `/api/projects/${id}/costs`)).body.length, 0);
  await call('alice', 'PUT', `/api/projects/${id}/money`, { contractAmountCents: 1000000 });
  // Billable defaults to the cost; the contract goes up by it.
  const same = (await call('alice', 'POST', `/api/projects/${id}/costs`, body)).body;
  let lines = (await call('alice', 'GET', `/api/projects/${id}/payments`)).body;
  assert.deepEqual(lines.map((p) => [p.id, p.title, p.amountCents, p.isChangeOrder]), [[same.changeOrderPaymentId, 'CO 1 - Extra outlet', 40000, true]]);
  // A marked-up billable amount is kept apart from the cost.
  await call('alice', 'POST', `/api/projects/${id}/costs`, { description: 'Paint', amountCents: 10000, changeOrder: { name: 'CO 2', amountCents: 15000 } });
  lines = (await call('alice', 'GET', `/api/projects/${id}/payments`)).body;
  assert.deepEqual(lines.map((p) => p.amountCents), [40000, 15000]);
  assert.equal((await call('alice', 'GET', `/api/projects/${id}/money`)).body.contractAmountCents, 1055000);
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${id}/costs`)).body.map((c) => c.amountCents).sort(), [10000, 40000]);
  // A change order needs its name, and a malformed one saves nothing.
  for (const changeOrder of [{ name: '' }, 'yes', []]) {
    assert.equal((await call('alice', 'POST', `/api/projects/${id}/costs`, { description: 'Bad', amountCents: 1, changeOrder })).status, 400, JSON.stringify(changeOrder));
  }
  assert.equal((await call('alice', 'GET', `/api/projects/${id}/costs`)).body.length, 2);
  // An ordinary cost adds nothing to Payments.
  await call('alice', 'POST', `/api/projects/${id}/costs`, { description: 'Permit', amountCents: 500 });
  assert.equal((await call('alice', 'GET', `/api/projects/${id}/payments`)).body.length, 2);
});

test('a cost can be changed, and a change order amount moves the contract by the difference', async () => {
  const { call } = await setup();
  const id = (await call('alice', 'POST', '/api/projects', { name: 'Edit job' })).body.id;
  await call('alice', 'PUT', `/api/projects/${id}/money`, { contractAmountCents: 1000000 });
  const cost = (await call('alice', 'POST', `/api/projects/${id}/costs`, { description: 'Tile', amountCents: 16526, paidBy: 'Luis', costDate: '2026-12-05', changeOrder: { name: 'CO tile', amountCents: 17000 } })).body;
  const changed = (await call('alice', 'PATCH', `/api/costs/${cost.id}`, { description: 'Floor tile', amountCents: 18000, paidBy: '', costDate: null })).body;
  assert.deepEqual([changed.description, changed.amountCents, changed.paidBy, changed.costDate], ['Floor tile', 18000, '', null]);
  assert.equal((await call('alice', 'PATCH', `/api/costs/${cost.id}`, { description: '', amountCents: 1 })).status, 400);
  // Another company cannot change it (crew are refused in the money test above).
  assert.equal((await call('bob', 'PATCH', `/api/costs/${cost.id}`, { description: 'X', amountCents: 1 })).status, 404);
  // The change order: 17,000 cents -> 20,000 cents raises the contract by 3,000.
  await call('alice', 'PATCH', `/api/payments/${cost.changeOrderPaymentId}`, { title: 'CO floor tile', amountCents: 20000 });
  assert.equal((await call('alice', 'GET', `/api/projects/${id}/money`)).body.contractAmountCents, 1020000);
  // A share of the contract leaves the contract alone when its amount changes.
  const share = (await call('alice', 'POST', `/api/projects/${id}/payments`, { title: 'Deposit', amountCents: 100000 })).body;
  await call('alice', 'PATCH', `/api/payments/${share.id}`, { amountCents: 150000 });
  assert.equal((await call('alice', 'GET', `/api/projects/${id}/money`)).body.contractAmountCents, 1020000);
});

test('report rows: work for everyone on the job, money only with financials.view, never across companies', async () => {
  const { db, call } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Oak Ave TI' })).body;
  await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Demo' });
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1000000 });
  const pay = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Deposit', amountCents: 250000 })).body;
  await call('alice', 'PATCH', `/api/payments/${pay.id}`, { billedOn: '2026-01-02' });
  await call('alice', 'POST', `/api/projects/${job.id}/receipts`, { amountCents: 100000, receivedOn: '2026-01-10', method: 'check', reference: '101', paymentId: pay.id });
  await call('alice', 'POST', `/api/projects/${job.id}/costs`, { description: 'Permit', amountCents: 30000, paidBy: 'Us', costDate: '2026-01-03' });

  const work = (await call('alice', 'GET', '/api/reports/work')).body;
  assert.equal(work.jobs.length, 1);
  assert.ok(work.tasks.some((t) => t.title === 'Demo' && t.projectId === job.id));
  const money = (await call('alice', 'GET', '/api/reports/money')).body;
  assert.deepEqual(money.contracts, [{ projectId: job.id, contractCents: 1000000, fromBooks: false, booksDate: null }]);
  // A job with no amount typed takes its contract value and day from its QuickBooks invoices.
  const booked = (await call('alice', 'POST', '/api/projects', { name: 'UPS 1234' })).body;
  for (const [id, day, total] of [['1', '2026-02-10', 400000], ['2', '2026-03-01', 150000]]) {
    await db.query(`INSERT INTO qb_invoices (company_id, project_id, qb_id, txn_date, total_cents, balance_cents) SELECT company_id, id, $2, $3, $4, 0 FROM projects WHERE id = $1`, [booked.id, id, day, total]);
  }
  const withBooks = (await call('alice', 'GET', '/api/reports/money')).body.contracts.find((c) => c.projectId === booked.id);
  assert.deepEqual(withBooks, { projectId: booked.id, contractCents: 550000, fromBooks: true, booksDate: '2026-02-10' });
  await db.query('DELETE FROM qb_invoices WHERE project_id = $1', [booked.id]);
  await call('alice', 'PATCH', `/api/projects/${booked.id}`, { archived: true });
  assert.equal(money.lines.length, 1);
  // The receipt is listed once, with its own day; nothing is added for the part not yet paid.
  assert.deepEqual(money.income.map((r) => [r.amountCents, r.date, r.method]), [[100000, '2026-01-10', 'check']]);
  assert.deepEqual(money.costs.map((c) => [c.title, c.amountCents, c.source]), [['Permit', 30000, 'cost']]);

  // Crew see the work rows of jobs they may see, and no money at all.
  assert.equal((await call('dana', 'GET', '/api/reports/work')).status, 200);
  assert.equal((await call('dana', 'GET', '/api/reports/money')).status, 403);
  // Another company gets none of it.
  const other = (await call('bob', 'GET', '/api/reports/money')).body;
  assert.deepEqual([other.contracts, other.lines, other.income, other.costs], [[], [], [], []]);
  assert.equal((await call('bob', 'GET', '/api/reports/work')).body.jobs.length, 0);
});

test('money recorded on lines and in QuickBooks is counted once on the Jobs list', async () => {
  // A job kept in both places: QuickBooks shows $10,000 paid and $2,000 owed on its invoice, and the same $10,000 is
  // recorded on its lines. The list shows $10,000 received (not $20,000) and what the lines still owe.
  const { db, call } = await setup();
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 0250' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1200000 });
  await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Contract', amountCents: 1200000 });
  await call('alice', 'POST', `/api/projects/${job.id}/receipts`, { amountCents: 1000000, receivedOn: '2026-02-13', method: 'check' });
  await db.query(`INSERT INTO qb_invoices (company_id, project_id, qb_id, txn_date, total_cents, balance_cents) SELECT company_id, id, 'q1', '2026-02-02', 1200000, 200000 FROM projects WHERE id = $1`, [job.id]);
  const row = (await call('alice', 'GET', '/api/project-money')).body.find((m) => m.projectId === job.id);
  assert.equal(row.receivedCents, 1000000);
  assert.equal(row.waitingCents, 200000);
  // With nothing recorded on its lines, QuickBooks money still counts.
  const other = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6709' })).body;
  await db.query(`INSERT INTO qb_invoices (company_id, project_id, qb_id, txn_date, total_cents, balance_cents) SELECT company_id, id, 'q2', '2026-01-01', 500000, 100000 FROM projects WHERE id = $1`, [other.id]);
  const row2 = (await call('alice', 'GET', '/api/project-money')).body.find((m) => m.projectId === other.id);
  assert.equal(row2.receivedCents, 400000);
  assert.equal(row2.waitingCents, 100000);
});
