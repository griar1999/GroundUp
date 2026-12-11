// The tabs a job leaves out (0063, PATCH /api/projects/:id { hiddenTabs }): only tabs from the list, Job never,
// read back with the job, and only people who may edit jobs can change them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';

test('a job keeps the tabs it leaves out; unknown tabs and Job are refused; crew cannot change them', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), cory: person('cory') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const crew = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'cory@example.com', role: 'crew' })).body;
  await call('cory', 'POST', '/api/invitations/accept', { token: crew.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Small job' })).body;
  assert.deepEqual(job.hiddenTabs, []);
  const saved = await call('alice', 'PATCH', `/api/projects/${job.id}`, { hiddenTabs: ['rfis', 'submittals', 'rfis'] });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.hiddenTabs, ['rfis', 'submittals']);
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}`)).body.hiddenTabs, ['rfis', 'submittals']);
  assert.equal((await call('alice', 'PATCH', `/api/projects/${job.id}`, { hiddenTabs: ['job'] })).status, 400, 'Job always shows');
  assert.equal((await call('alice', 'PATCH', `/api/projects/${job.id}`, { hiddenTabs: 'rfis' })).status, 400);
  assert.equal((await call('cory', 'PATCH', `/api/projects/${job.id}`, { hiddenTabs: [] })).status, 403);
  assert.deepEqual((await call('alice', 'PATCH', `/api/projects/${job.id}`, { hiddenTabs: [] })).body.hiddenTabs, []);
});
