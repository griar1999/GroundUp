// Price book and priced estimate lines (src/services/price-book.js, src/services/estimates.js, 0053): a new
// company starts with the starter prices; a line priced as quantity x unit cost; the markup rules on the UPS
// form's markup lines; saved versions; and that all of it is money, one company only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { STARTER_PRICES, DEFAULT_RULES, DEFAULT_EXCLUSIONS } from '../src/services/price-book.js';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8443' })).body;
  return { call, at: `/api/projects/${job.id}/estimate` };
}

test('the price book starts with the starter prices and is money, one company only', async () => {
  const { call } = await setup();
  const book = (await call('alice', 'GET', '/api/price-items')).body;
  assert.equal(book.items.length, STARTER_PRICES.length);
  assert.deepEqual(book.rules, { ...DEFAULT_RULES, exclusions: DEFAULT_EXCLUSIONS });
  const led = book.items.find((i) => i.name === '2x4 LED, new');
  assert.deepEqual([led.unit, led.unitCostCents, led.usedOn, led.recentCents], ['ea', 12500, 0, []]);
  assert.equal((await call('pam', 'GET', '/api/price-items')).status, 403);
  assert.equal((await call('pam', 'POST', '/api/price-items', { name: 'X' })).status, 403);

  const made = (await call('alice', 'POST', '/api/price-items', { name: '  Exit   sign ', category: 'Lighting', unit: 'ea', unitCostCents: 18000 })).body;
  assert.equal(made.name, 'Exit sign');
  assert.equal((await call('alice', 'POST', '/api/price-items', { name: 'exit sign' })).status, 409);
  assert.equal((await call('alice', 'POST', '/api/price-items', { name: '' })).status, 400);
  assert.equal((await call('alice', 'POST', '/api/price-items', { name: 'Bad', unitCostCents: 1.5 })).status, 400);
  // Another company neither sees nor changes it.
  assert.equal((await call('bob', 'GET', '/api/price-items')).body.items.some((i) => i.name === 'Exit sign'), false);
  assert.equal((await call('bob', 'PUT', `/api/price-items/${made.id}`, { name: 'Mine', unitCostCents: 1 })).status, 404);
  assert.equal((await call('bob', 'DELETE', `/api/price-items/${made.id}`)).status, 404);
  assert.equal((await call('alice', 'PUT', `/api/price-items/${made.id}`, { name: 'Exit sign', category: 'Lighting', unit: 'ea', unitCostCents: 19500 })).status, 204);
  assert.equal((await call('alice', 'GET', '/api/price-items')).body.items.find((i) => i.id === made.id).unitCostCents, 19500);

  assert.equal((await call('alice', 'PUT', '/api/estimate-rules', { jsmlCentsPerSf: 1300, jsmlMinCents: 900000, ohpBp: 1800, ohpMinCents: 1200000 })).status, 204);
  assert.equal((await call('alice', 'PUT', '/api/estimate-rules', { jsmlCentsPerSf: 1300, jsmlMinCents: 900000, ohpBp: 12000, ohpMinCents: 0 })).status, 400);
  assert.equal((await call('pam', 'PUT', '/api/estimate-rules', DEFAULT_RULES)).status, 403);
  assert.deepEqual((await call('alice', 'GET', '/api/price-items')).body.rules, { jsmlCentsPerSf: 1300, jsmlMinCents: 900000, ohpBp: 1800, ohpMinCents: 1200000, exclusions: DEFAULT_EXCLUSIONS });
  assert.deepEqual((await call('bob', 'GET', '/api/price-items')).body.rules, { ...DEFAULT_RULES, exclusions: DEFAULT_EXCLUSIONS });
});

test('a line priced as quantity x unit cost; the markup lines follow the rules; versions are kept whole', async () => {
  const { call, at } = await setup();
  await call('alice', 'POST', at, { template: 'ups-laser-lite' });
  await call('alice', 'PUT', at, { kind: 'budget', sizeSf: 909 });
  let e = (await call('alice', 'GET', at)).body.estimate;
  const line = (item) => e.lines.find((l) => l.item === item);
  // An empty form shows no bid, even with its markup lines on the rules.
  assert.deepEqual([e.totalCents, line('Job Site Material & Labor').source, line('Contractor Overhead').rule], [0, 'rule', 'ohp']);

  const led = (await call('alice', 'GET', '/api/price-items')).body.items.find((i) => i.name === '2x4 LED, new');
  const lights = line('New 2 X 2 - 2x4 Lights');
  assert.equal((await call('alice', 'PUT', `${at}/lines/${lights.id}`, { qty: 14, unit: 'ea', unitCostCents: 13000, priceItemId: led.id, sheet: 'RCP A-3', comment: '14 new per RCP', updateBook: true })).status, 204);
  assert.equal((await call('alice', 'PUT', `${at}/lines/${lights.id}`, { qty: 1.234, unitCostCents: 100 })).status, 400);
  assert.equal((await call('alice', 'PUT', `${at}/lines/${lights.id}`, { qty: 2, unitCostCents: 100, source: 'rule' })).status, 400);
  assert.equal((await call('alice', 'PUT', `${at}/lines/${line('Dumpster Cost and Permit').id}`, { bidCents: 330000 })).status, 204);
  assert.equal((await call('alice', 'PUT', `${at}/lines/${line('Keyless Entry / Low Voltage').id}`, { source: 'excl', bidCents: 99999 })).status, 204);

  e = (await call('alice', 'GET', at)).body.estimate;
  assert.deepEqual([line('New 2 X 2 - 2x4 Lights').bidCents, line('New 2 X 2 - 2x4 Lights').qty, line('New 2 X 2 - 2x4 Lights').source, line('New 2 X 2 - 2x4 Lights').sheet], [182000, 14, 'book', 'RCP A-3']);
  assert.equal(line('Keyless Entry / Low Voltage').bidCents, 0);
  // Work $5,120: JSML = max($10,000, 909 SF x $12.50 = $11,362.50); OH&P = max($10,000, 15% of $16,482.50).
  assert.equal(line('Job Site Material & Labor').bidCents, 1136250);
  assert.equal(line('Contractor Overhead').bidCents, 1000000);
  assert.deepEqual([e.totalCents, e.markupCents, e.costCents], [512000 + 1136250 + 1000000, 2136250, 512000]);
  // "Update price book" set the item to the line's unit cost, and the item now counts this estimate.
  const after = (await call('alice', 'GET', '/api/price-items')).body.items.find((i) => i.id === led.id);
  assert.deepEqual([after.unitCostCents, after.usedOn, after.recentCents], [13000, 1, [13000]]);

  // A markup line typed by hand stops following the rule; set back to the rule, it follows again.
  const ohp = line('Contractor Overhead');
  await call('alice', 'PUT', `${at}/lines/${ohp.id}`, { bidCents: 1500000 });
  await call('alice', 'PUT', at, { kind: 'budget', sizeSf: 2000 });
  e = (await call('alice', 'GET', at)).body.estimate;
  assert.deepEqual([line('Job Site Material & Labor').bidCents, line('Contractor Overhead').bidCents], [2500000, 1500000]);
  await call('alice', 'PUT', `${at}/lines/${ohp.id}`, { source: 'rule' });
  e = (await call('alice', 'GET', at)).body.estimate;
  assert.equal(line('Contractor Overhead').bidCents, Math.max(1000000, Math.round((512000 + 2500000) * 0.15)));

  // Saving a version keeps the BUDGET bid as it stood and carries on as FIRM v2.
  const budgetTotal = e.totalCents;
  assert.equal((await call('pam', 'POST', `${at}/versions`, { kind: 'firm' })).status, 403);
  assert.deepEqual((await call('alice', 'POST', `${at}/versions`, { kind: 'firm' })).body, { version: 2 });
  await call('alice', 'PUT', `${at}/lines/${line('Dumpster Cost and Permit').id}`, { bidCents: 400000 });
  e = (await call('alice', 'GET', at)).body.estimate;
  assert.deepEqual([e.kind, e.version, e.versions.map((v) => [v.version, v.kind, v.totalCents])], ['firm', 2, [[1, 'budget', budgetTotal]]]);
  const v1 = (await call('alice', 'GET', `${at}/versions/1`)).body;
  assert.equal(v1.lines.find((l) => l.item === 'Dumpster Cost and Permit').bidCents, 330000);
  assert.equal((await call('alice', 'GET', `${at}/versions/7`)).status, 404);
  assert.equal((await call('pam', 'GET', `${at}/versions/1`)).status, 403);

  // Removing the item keeps the line's numbers and drops only the link.
  await call('alice', 'DELETE', `/api/price-items/${led.id}`);
  e = (await call('alice', 'GET', at)).body.estimate;
  assert.deepEqual([line('New 2 X 2 - 2x4 Lights').bidCents, line('New 2 X 2 - 2x4 Lights').priceItemId], [182000, null]);
});
