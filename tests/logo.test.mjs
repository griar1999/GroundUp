// The company's logo (src/services/companies.js, 0044): only an owner changes it,
// only a PNG or JPEG is accepted (by its own bytes), and a client sees it only
// through the secret link of an invoice that company sent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { logoMime } from '../src/services/companies.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

test('a picture is told by its first bytes', () => {
  assert.equal(logoMime(PNG), 'image/png');
  assert.equal(logoMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1])), 'image/jpeg');
  assert.equal(logoMime(SVG), null);
});

test('an owner uploads and removes the logo; others cannot; another company never sees it', async () => {
  const db = await freshDb();
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), olga: person('olga') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const office = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'olga@example.com', role: 'office' })).body;
  await call('olga', 'POST', '/api/invitations/accept', { token: office.token });
  const raw = (user, method, bytes) => app.request('/api/company/logo', { method, headers: { 'x-test-user': user, 'content-type': 'application/octet-stream' }, body: bytes });

  assert.equal((await call('alice', 'GET', '/api/company')).body.logoVersion, 0);
  assert.equal((await raw('alice', 'GET')).status, 404);
  assert.equal((await raw('alice', 'PUT', SVG)).status, 400, 'an SVG can carry script and is refused');
  assert.equal((await raw('alice', 'PUT', new Uint8Array(1024 * 1024 + 10).fill(0xff))).status, 400, 'over 1 MB');
  assert.equal((await raw('olga', 'PUT', PNG)).status, 403, 'office staff see it but only an owner changes it');
  const saved = await raw('alice', 'PUT', PNG);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).logoVersion, 1);
  const got = await raw('olga', 'GET');
  assert.deepEqual([got.status, got.headers.get('content-type'), got.headers.get('x-content-type-options')], [200, 'image/png', 'nosniff']);
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), PNG);
  assert.equal((await raw('bob', 'GET')).status, 404, "another company's settings never show it");
  assert.equal((await app.request('/api/public/invoice/not-a-real-token-not-a-real-token/logo')).status, 404, 'no invoice link, no logo');

  assert.equal((await raw('olga', 'DELETE')).status, 403);
  assert.equal((await (await raw('alice', 'DELETE')).json()).logoVersion, 0);
  assert.equal((await raw('alice', 'GET')).status, 404);
});
