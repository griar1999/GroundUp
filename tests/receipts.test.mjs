// Receipts and the items on them (src/services/receipts.js): a photo is read
// into a draft, a checked receipt is saved with its lines (adding the cost
// and attaching the photo when it comes from the Costs card), the Items and
// Suppliers lists build from the lines, and only money people see any of it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createReader, draftFrom } from '../src/services/receipts.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const READ = { supplier: 'Home Depot', date: '2026-12-05', total: 530, tax: 38.04, lines: [{ description: 'Thinset mortar 50 lb', quantity: 6, unit_price: 24.98 }, { description: '  ', quantity: 1, unit_price: 1 }, { description: 'Grout, charcoal 25 lb', quantity: 0, unit_price: 32.5 }] };

test('what the reader says becomes a draft in cents; odd values become blanks', () => {
  assert.deepEqual(draftFrom(READ), { supplier: 'Home Depot', date: '2026-12-05', totalCents: 53000, taxCents: 3804, lines: [{ description: 'Thinset mortar 50 lb', qty: 6, unitCents: 2498 }, { description: 'Grout, charcoal 25 lb', qty: 1, unitCents: 3250 }] });
  assert.deepEqual(draftFrom({ date: 'yesterday', total: 'x' }), { supplier: '', date: '', totalCents: 0, taxCents: 0, lines: [] });
});

test('the reader sends the picture to the Messages API and reads the JSON it answers with', async () => {
  const asked = [];
  const fakeApi = async (url, init) => {
    asked.push({ url: String(url), body: JSON.parse(init.body), headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(READ) }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  assert.equal(createReader({}).configured, false);
  await assert.rejects(createReader({}).read(JPEG, 'image/jpeg'), /not set up/);
  const reader = createReader({ ANTHROPIC_API_KEY: 'test-key' }, fakeApi);
  const draft = await reader.read(JPEG, 'image/jpeg');
  assert.equal(draft.lines.length, 2);
  assert.match(asked[0].url, /\/v1\/messages/);
  assert.equal(asked[0].body.model, 'claude-opus-5-5');
  assert.equal(asked[0].body.messages[0].content[0].source.media_type, 'image/jpeg');
  assert.equal(asked[0].body.output_config.format.type, 'json_schema');
  await assert.rejects(reader.read(JPEG, 'application/pdf'), /picture/);
});

test('a checked receipt is saved with its lines; items and suppliers build from them; crew and other companies see nothing', async () => {
  const db = await freshDb();
  const reader = { configured: true, read: async () => draftFrom(READ) };
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') }, { reader });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars - 0004' })).body;
  const scan = (who) => app.request('/api/supplier-receipts/scan', { method: 'POST', headers: { 'x-test-user': who, 'content-type': 'application/octet-stream' }, body: JPEG });
  assert.equal((await scan('carl')).status, 403);
  const draft = await (await scan('alice')).json();
  assert.equal(draft.supplier, 'Home Depot');

  // From the Costs card: the cost is added and the photo attached, then the receipt saved against both.
  const saved = (await call('alice', 'POST', '/api/supplier-receipts', { ...draft, projectId: job.id, newCost: { paidBy: 'G' }, fileName: 'receipt.jpg', fileBase64: Buffer.from(JPEG).toString('base64') })).body;
  assert.equal(saved.lines.length, 2);
  assert.ok(saved.costId && saved.attachmentId);
  const costs = (await call('alice', 'GET', `/api/projects/${job.id}/costs`)).body;
  assert.deepEqual(costs.map((c) => [c.description, c.amountCents, c.paidBy]), [['Home Depot', 53000, 'G']]);
  assert.equal((await call('alice', 'POST', '/api/supplier-receipts', { ...draft, lines: [], projectId: job.id })).status, 400, 'a receipt needs at least one item');
  assert.equal((await call('bob', 'POST', '/api/supplier-receipts', { ...draft, projectId: job.id })).status, 400, "another company's job cannot be named");

  // The same item bought again, dearer: the directory shows the latest price and how often.
  await call('alice', 'POST', '/api/supplier-receipts', { supplier: 'Floor & Decor', date: '2026-12-06', totalCents: 2700, taxCents: 0, lines: [{ description: 'thinset mortar 50lb', qty: 1, unitCents: 2700 }], projectId: job.id });
  const dir = (await call('alice', 'GET', '/api/items')).body;
  assert.deepEqual(dir.items.map((i) => [i.name, i.times, i.lastCents, i.lastSupplier]), [['Grout, charcoal 25 lb', 1, 3250, 'Home Depot'], ['thinset mortar 50lb', 2, 2700, 'Floor & Decor']]);
  assert.deepEqual(dir.suppliers.map((s) => [s.name, s.receipts, s.items]), [['Home Depot', 1, 2], ['Floor & Decor', 1, 1]]);
  const mine = (await call('alice', 'GET', `/api/projects/${job.id}/receipt-items`)).body;
  assert.deepEqual([mine.receipts.length, mine.lines.length, mine.lines.every((l) => l.paymentId === null)], [2, 3, true]);

  assert.equal((await call('carl', 'GET', '/api/items')).status, 403, 'crew never see receipts');
  assert.deepEqual((await call('bob', 'GET', '/api/items')).body, { items: [], suppliers: [] });
  assert.equal((await call('bob', 'DELETE', `/api/supplier-receipts/${saved.id}`)).status, 404);
  assert.equal((await call('alice', 'DELETE', `/api/supplier-receipts/${saved.id}`)).status, 204);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/costs`)).body.length, 1, 'removing a receipt leaves its cost');
});
