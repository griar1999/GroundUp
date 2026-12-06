// A step's date is either due (a reminder: it can be late) or noted (when
// something happened: never late). src/services/projects.js, migration 0043.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

test('a noted date is never late or next; picking a date makes it due again', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 4592' })).body;
  const step = (await call('alice', 'POST', `/api/projects/${job.id}/tasks`, { title: 'Resubmittal Set', dueDate: '2020-01-02', dueTime: '09:00' })).body;
  assert.equal(step.dateKind, 'due', 'a typed date is a reminder');
  const board = async () => (await call('alice', 'GET', '/api/projects')).body.find((j) => j.id === job.id);
  assert.deepEqual([(await board()).lateCount, (await board()).nextTitle], [1, 'Resubmittal Set']);

  const noted = (await call('alice', 'PATCH', `/api/tasks/${step.id}`, { dateKind: 'noted' })).body;
  assert.deepEqual([noted.dateKind, noted.dueDate], ['noted', '2020-01-02'], 'the day stays on the step');
  assert.deepEqual([(await board()).lateCount, (await board()).nextTitle], [0, null], 'not late and not next on the job card');
  const work = (await call('alice', 'GET', '/api/reports/work')).body.tasks.find((t) => t.id === step.id);
  assert.equal(work.dueDate, null, 'the Dashboard and reports see no date to act on');

  assert.equal((await call('alice', 'PATCH', `/api/tasks/${step.id}`, { dateKind: 'sometimes' })).status, 400);
  // Ticking or renaming leaves the kind alone; picking a date is setting a reminder.
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${step.id}`, { title: 'Resubmittal' })).body.dateKind, 'noted');
  assert.equal((await call('alice', 'PATCH', `/api/tasks/${step.id}`, { dueDate: '2020-02-03', dueTime: '09:00' })).body.dateKind, 'due');
  assert.equal((await board()).lateCount, 1);
});
