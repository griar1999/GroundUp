// tests/job-end-date.test.mjs
// A job moved to a finished status gets today's date (Pacific) as its end date when it has none
// (src/services/projects.js updateProject), so Reports > Profit by job can list the jobs completed in a period.
// A date already there is kept, and moving the job back to an open status clears it. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

test('a finished status fills in the end date once; a typed one stays', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const groups = (await call('alice', 'GET', '/api/settings/statuses')).body.filter((s) => s.kind === 'group');
  const finished = groups.find((g) => g.isClosed || /^(complete|completed|done|closed)$/i.test(g.label.trim()));
  const open = groups.find((g) => g !== finished && !g.isClosed && !/^(complete|completed|done|closed)$/i.test(g.label.trim()));
  assert.ok(finished && open, 'the default statuses have a finished one and an open one');
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

  const a = (await call('alice', 'POST', '/api/projects', { name: 'UPS 1' })).body;
  await call('alice', 'PATCH', `/api/projects/${a.id}`, { groupId: open.id });
  assert.equal((await call('alice', 'GET', `/api/projects/${a.id}`)).body.endDate ?? null, null, 'not finished: no date');
  await call('alice', 'PATCH', `/api/projects/${a.id}`, { groupId: finished.id });
  assert.equal((await call('alice', 'GET', `/api/projects/${a.id}`)).body.endDate, today);
  await call('alice', 'PATCH', `/api/projects/${a.id}`, { groupId: open.id });
  assert.equal((await call('alice', 'GET', `/api/projects/${a.id}`)).body.endDate ?? null, null, 'reopened: the end date is cleared');

  const b = (await call('alice', 'POST', '/api/projects', { name: 'UPS 2' })).body;
  await call('alice', 'PATCH', `/api/projects/${b.id}`, { endDate: '2026-11-30' });
  await call('alice', 'PATCH', `/api/projects/${b.id}`, { groupId: finished.id });
  assert.equal((await call('alice', 'GET', `/api/projects/${b.id}`)).body.endDate, '2026-11-30', 'a date already there stays');
});
