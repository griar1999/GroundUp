// Who a step is for (migration 0051, src/services/projects.js addTask / updateTask): only an active
// member of the same company can be named, and the name comes back on the step for the To Do list.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

test('a step can be given to someone in the company, changed and cleared; nobody else can be named', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Bravo Builders' });
  const crew = async (jobId, who) => (await call(who, 'GET', `/api/projects/${jobId}/crew`)).body;
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 4592' })).body;
  const me = (await crew(job.id, 'alice'))[0];

  const step = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Install signage', dueDate: '2026-12-11', dueTime: '07:00', assigneeId: me.userId })).body;
  assert.deepEqual([step.assigneeId, step.assigneeName], [me.userId, me.name]);
  const loaded = (await call('alice', 'GET', `/api/projects/${job.id}`)).body.tasks.find((t) => t.id === step.id);
  assert.equal(loaded.assigneeName, me.name, 'the job page sees the name');

  // Renaming leaves the person alone; null clears it.
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${step.id}`, { title: 'Signage' })).body.assigneeId, me.userId);
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${step.id}`, { assigneeId: null })).body.assigneeId, null);

  // Someone from another company, or anything that is not a person, is refused.
  const bravoJob = (await call('bob', 'POST', '/api/projects', { name: 'Bravo job' })).body;
  const bob = (await crew(bravoJob.id, 'bob'))[0];
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${step.id}`, { assigneeId: bob.userId })).status, 400);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'X', assigneeId: 'nobody' })).status, 400);
});
