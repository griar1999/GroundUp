// File storage (src/services/storage.js, 0025): bytes live in object storage
// under the company's own prefix, the database decides who may read them,
// and files saved before the move still open.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { memoryStorage } from '../src/services/storage.js';

const PDF = Buffer.from('%PDF-1.4 hello').toString('base64');

test('a file is stored outside the database, read through it, and removed with its row', async () => {
  const db = await freshDb();
  const files = memoryStorage();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob') }, { files });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const company = (await call('alice', 'GET', '/api/me')).body.current.companyId;
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6626' })).body;
  const step = job.tasks[0];
  const made = (await call('alice', 'POST', `/api/projects/${job.id}/attachments`, { ownerKind: 'task', ownerId: step.id, fileName: 'permit.pdf', fileBase64: PDF })).body;

  const row = (await db.query('SELECT file_base64, storage_key FROM attachments WHERE id = $1', [made.id])).rows[0];
  assert.equal(row.file_base64, null);
  assert.equal(row.storage_key, `${company}/${job.id}/${made.id}`);
  assert.deepEqual([...files.objects.keys()], [row.storage_key]);

  const got = await call('alice', 'GET', `/api/attachments/${made.id}/file`);
  assert.equal(got.body, '%PDF-1.4 hello');
  // Another company cannot reach it, whatever it asks for.
  assert.equal((await call('bob', 'GET', `/api/attachments/${made.id}/file`)).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/attachments/${made.id}`)).status, 404);
  assert.equal(files.objects.size, 1);

  assert.equal((await call('alice', 'DELETE', `/api/attachments/${made.id}`)).status, 204);
  assert.equal(files.objects.size, 0);

  // A file kept in the database from before the move still opens.
  await db.query(
    `INSERT INTO attachments (company_id, project_id, task_id, file_name, mime, size_bytes, file_base64) VALUES ($1, $2, $3, 'old.pdf', 'application/pdf', 14, $4)`,
    [company, job.id, step.id, PDF],
  );
  const old = (await call('alice', 'GET', `/api/projects/${job.id}/attachments`)).body[0];
  assert.equal((await call('alice', 'GET', `/api/attachments/${old.id}/file`)).body, '%PDF-1.4 hello');
});
