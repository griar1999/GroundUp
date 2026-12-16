// Receipts and the items on them (src/services/receipts.js): a photo is read
// into a draft, a checked receipt is saved with its lines (adding the cost
// and attaching the photo when it comes from the Costs card), the Items and
// Suppliers lists build from the lines, and only money people see any of it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { createReader, draftFrom, costMicros } from '../src/services/receipts.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const READ = { supplier: 'Home Depot', date: '2026-12-05', total: 530, tax: 38.04, lines: [{ description: 'Thinset mortar 50 lb', quantity: 6, unit_price: 24.98 }, { description: '  ', quantity: 1, unit_price: 1 }, { description: 'Grout, charcoal 25 lb', quantity: 0, unit_price: 32.5 }] };

test('what the reader says becomes a draft in cents; odd values become blanks', () => {
  assert.deepEqual(draftFrom({ ...READ, job: ' Yuma ' }), { supplier: 'Home Depot', date: '2026-12-05', job: 'Yuma', totalCents: 53000, taxCents: 3804, lines: [{ description: 'Thinset mortar 50 lb', qty: 6, unitCents: 2498 }, { description: 'Grout, charcoal 25 lb', qty: 1, unitCents: 3250 }] });
  assert.deepEqual(draftFrom({ date: 'yesterday', total: 'x' }), { supplier: '', date: '', job: '', totalCents: 0, taxCents: 0, lines: [] });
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
  await assert.rejects(reader.read(JPEG, 'text/csv'), /picture or a PDF/);
  // The service refusing the first form of the request is asked once more in the plain form; a money problem is said plainly.
  const calls = [];
  const picky = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(Boolean(body.fallbacks));
    if (body.fallbacks) return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fallbacks: Extra inputs are not permitted' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(READ) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  assert.equal((await createReader({ ANTHROPIC_API_KEY: 'test-key' }, picky).read(JPEG, 'image/jpeg')).supplier, 'Home Depot');
  assert.deepEqual(calls, [true, false]);
  // A key not tied to a workspace: the workspace id from the Worker variable goes along as a header.
  const seen = [];
  const ok = async (url, init) => { seen.push(new Headers(init.headers).get('anthropic-workspace-id')); return new Response(JSON.stringify({ id: 'msg_3', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(READ) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  await createReader({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_WORKSPACE_ID: ' wrkspc_01Sample ' }, ok).read(JPEG, 'image/jpeg');
  await createReader({ ANTHROPIC_API_KEY: 'test-key' }, ok).read(JPEG, 'image/jpeg');
  assert.deepEqual(seen, ['wrkspc_01Sample', null]);
  const unscoped = async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  await assert.rejects(createReader({ ANTHROPIC_API_KEY: 'test-key' }, unscoped).read(JPEG, 'image/jpeg'), /ANTHROPIC_WORKSPACE_ID/);
  const broke = async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  await assert.rejects(createReader({ ANTHROPIC_API_KEY: 'test-key' }, broke).read(JPEG, 'image/jpeg'), /no credit yet/);
  // A PDF invoice goes as a document, not as an image.
  await reader.read(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), 'application/pdf');
  assert.deepEqual([asked[1].body.messages[0].content[0].type, asked[1].body.messages[0].content[0].source.media_type], ['document', 'application/pdf']);
});

test('a checked receipt is saved with its lines; items and suppliers build from them; crew and other companies see nothing', async () => {
  const db = await freshDb();
  const reader = { configured: true, read: async () => draftFrom(READ) };
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob'), carl: person('carl') }, { reader });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars - 0004' })).body;
  const scan = (who) => app.request('/api/supplier-receipts/scan', { method: 'POST', headers: { 'x-test-user': who, 'content-type': 'application/octet-stream' }, body: JPEG });
  assert.equal((await scan('carl')).status, 200, 'crew may send a receipt in to be read');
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
  // Each purchase of an item bought twice: newest first, with its job, supplier and price.
  const thinset = dir.items.find((i) => i.name === 'thinset mortar 50lb');
  assert.deepEqual(thinset.purchases.map((p) => [p.date, p.supplier, p.jobName, p.unitCents]), [['2026-12-06', 'Floor & Decor', 'Little Caesars - 0004', 2700], [thinset.purchases[1].date, 'Home Depot', 'Little Caesars - 0004', thinset.purchases[1].unitCents]]);
  assert.equal(thinset.purchases[1].projectId, job.id);
  const mine = (await call('alice', 'GET', `/api/projects/${job.id}/receipt-items`)).body;
  assert.deepEqual([mine.receipts.length, mine.lines.length, mine.lines.every((l) => l.paymentId === null)], [2, 3, true]);

  assert.equal((await call('carl', 'GET', '/api/items')).status, 403, 'crew never see receipts');

  // Crew send a receipt in for a job they can see: it goes onto the job, marked for review, tagged as a reimbursement,
  // and the cost says they paid. They get no amounts back and still cannot read costs or receipts.
  const before = (await call('alice', 'GET', `/api/projects/${job.id}/costs`)).body.length;
  const sent = await call('carl', 'POST', '/api/supplier-receipts', { ...draft, projectId: job.id, newCost: { paidBy: 'someone else' }, reimbursement: true, fileName: 'r.jpg', fileBase64: Buffer.from(JPEG).toString('base64') });
  assert.deepEqual([sent.status, sent.body], [200, { saved: true, needsReview: true }]);
  assert.equal((await call('carl', 'POST', '/api/supplier-receipts', { ...draft, costId: saved.costId })).status, 403, 'crew cannot attach a receipt to an existing cost');
  assert.equal((await call('carl', 'POST', '/api/supplier-receipts', { ...draft, projectId: '00000000-0000-4000-8000-000000000000', newCost: {} })).status, 404);
  assert.equal((await call('carl', 'GET', `/api/projects/${job.id}/costs`)).status, 403);
  assert.equal((await call('carl', 'GET', '/api/supplier-receipts/review')).status, 403);
  const costsNow = (await call('alice', 'GET', `/api/projects/${job.id}/costs`)).body;
  assert.equal(costsNow.length, before + 1);
  // The cost names the sender (from their own account), never whatever name the request carried.
  assert.ok(costsNow.at(-1).paidBy && costsNow.at(-1).paidBy !== 'someone else', 'the cost says the sender paid');
  const queue = (await call('alice', 'GET', '/api/supplier-receipts/review')).body;
  assert.deepEqual(queue.map((r) => [r.supplier, r.jobName, r.reimbursement, r.needsReview]), [['Home Depot', 'Little Caesars - 0004', true, true]]);
  assert.equal((await call('carl', 'POST', `/api/supplier-receipts/${queue[0].id}/reviewed`)).status, 403);
  assert.equal((await call('alice', 'POST', `/api/supplier-receipts/${queue[0].id}/reviewed`)).status, 204);
  assert.deepEqual((await call('alice', 'GET', '/api/supplier-receipts/review')).body, []);
  assert.deepEqual((await call('bob', 'GET', '/api/supplier-receipts/review')).body, []);
  const bobs = (await call('bob', 'GET', '/api/items')).body;
  assert.deepEqual([bobs.items, bobs.suppliers], [[], []]);
  assert.equal((await call('bob', 'DELETE', `/api/supplier-receipts/${saved.id}`)).status, 404);
  assert.equal((await call('alice', 'DELETE', `/api/supplier-receipts/${saved.id}`)).status, 204);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/costs`)).body.length, 2, 'removing a receipt leaves its cost');
});

test('receipt items go on a change order at cost plus the markup; the client sees item prices, never the markup', async () => {
  const db = await freshDb();
  const { app, call } = testApp(db, { alice: person('alice') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Little Caesars - 0004', clientName: 'Sample Franchisee' })).body;
  await call('alice', 'PUT', `/api/projects/${job.id}/money`, { contractAmountCents: 1450000, paymentStatusId: null });
  await call('alice', 'POST', '/api/supplier-receipts', { supplier: 'Home Depot', date: '2026-12-05', totalCents: 31238, taxCents: 0, projectId: job.id, lines: [{ description: 'Thinset mortar 50 lb', qty: 6, unitCents: 2498 }, { description: 'Grout, charcoal 25 lb', qty: 5, unitCents: 3250 }, { description: 'Tile spacers', qty: 4, unitCents: 647 }] });
  let rx = (await call('alice', 'GET', `/api/projects/${job.id}/receipt-items`)).body;
  assert.equal(rx.markupPercent, 10, 'the usual markup starts at 10%');
  // The owner changes the usual markup; a change order can still use its own.
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'auto', reminderDays: 3, markupPercent: 12.5 })).body.markupPercent, 12.5);
  assert.equal((await call('alice', 'PUT', '/api/settings/invoicing', { mode: 'auto', reminderDays: 3, markupPercent: 900 })).status, 400);
  const two = rx.lines.slice(0, 2).map((l) => l.id);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Materials', changeOrder: true, receiptLineIds: two, markupPercent: -1 })).status, 400);
  const co = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Materials', changeOrder: true, receiptLineIds: two, markupPercent: 10, amountCents: 1 })).body;
  // 24.98 + 10% = 27.48 x 6 = 164.88; 32.50 + 10% = 35.75 x 5 = 178.75; together 343.63.
  assert.equal(co.amountCents, 34363);
  assert.deepEqual(co.items, [{ description: 'Thinset mortar 50 lb', qty: 6, costCents: 2498, rateCents: 2748 }, { description: 'Grout, charcoal 25 lb', qty: 5, costCents: 3250, rateCents: 3575 }]);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents, 1450000 + 34363, 'the contract rises by the change order');
  rx = (await call('alice', 'GET', `/api/projects/${job.id}/receipt-items`)).body;
  assert.deepEqual(rx.lines.map((l) => Boolean(l.paymentId)), [true, true, false]);
  assert.equal((await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Again', changeOrder: true, receiptLineIds: two, markupPercent: 10 })).status, 400, 'an item goes on one change order only');

  // Edited from the change order's own page (owner, 2026-12-16): items ticked and the markup reprice it, and the contract
  // follows by the difference. An item on another change order cannot be taken; a payment line has no items.
  const all = rx.lines.map((l) => l.id);
  const edited = (await call('alice', 'PATCH', `/api/payments/${co.id}`, { title: 'Materials, tile', receiptLineIds: [all[0], all[2]], markupPercent: 20 })).body;
  // 24.98 + 20% = 29.98 x 6 = 179.88; 6.47 + 20% = 7.76 x 4 = 31.04; together 210.92.
  assert.equal(edited.amountCents, 21092);
  assert.equal(edited.title, 'Materials, tile');
  assert.deepEqual(edited.items.map((i) => i.description), ['Thinset mortar 50 lb', 'Tile spacers']);
  assert.equal(edited.markupPercent, 20);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/money`)).body.contractAmountCents, 1450000 + 21092, 'the contract follows the new amount');
  assert.deepEqual((await call('alice', 'GET', `/api/projects/${job.id}/receipt-items`)).body.lines.map((l) => l.paymentId === co.id), [true, false, true], 'the grout is free again');
  const other = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Grout', changeOrder: true, receiptLineIds: [all[1]], markupPercent: 10 })).body;
  assert.equal((await call('alice', 'PATCH', `/api/payments/${co.id}`, { receiptLineIds: [all[1]], markupPercent: 10 })).status, 400, 'an item on another change order cannot be taken');
  assert.equal((await call('alice', 'PATCH', `/api/payments/${co.id}`, { receiptLineIds: ['x'], markupPercent: 10 })).status, 400);
  const plain = (await call('alice', 'POST', `/api/projects/${job.id}/payments`, { title: 'Deposit', amountCents: 10000 })).body;
  assert.equal((await call('alice', 'PATCH', `/api/payments/${plain.id}`, { receiptLineIds: [], markupPercent: 10 })).status, 400, 'a payment line has no items');
  // Back to the first two items and 10%, as the rest of this test expects.
  assert.equal((await call('alice', 'DELETE', `/api/payments/${other.id}`)).status, 204);
  assert.equal((await call('alice', 'DELETE', `/api/payments/${plain.id}`)).status, 204);
  assert.equal((await call('alice', 'PATCH', `/api/payments/${co.id}`, { title: 'Materials', receiptLineIds: two, markupPercent: 10 })).body.amountCents, 34363);

  // The invoice the client opens has one line for the change order with its items as a note (quantity and name);
  // nothing on it says what the markup, the cost or each item's price was.
  const out = (await call('alice', 'POST', `/api/payments/${co.id}/invoice`)).body;
  const page = await (await app.request(`http://localhost/api/public/invoice/${out.link.split('#')[1]}`)).json();
  assert.deepEqual(page.lines, [{ product: 'Change Order', description: 'Materials · 2 items', note: '6 Thinset mortar 50 lb · 5 Grout, charcoal 25 lb', amountCents: 34363 }]);
  assert.ok(!/markup|costCents/i.test(JSON.stringify(page)), 'no markup and no cost on the public page');
});

test('reading receipts stops at the daily cap, across companies; the cost comes from the token counts', async () => {
  // $4 in and $20 out per million tokens on the usual model; a fallback attempt on another model is priced high.
  assert.equal(costMicros({ model: 'claude-opus-5-5', usage: { input_tokens: 2000, output_tokens: 500 } }), 2000 * 4 + 500 * 20);
  assert.equal(costMicros({ model: 'other', usage: { input_tokens: 1, output_tokens: 1, iterations: [{ model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 0 }, { model: 'other', input_tokens: 1000, output_tokens: 100 }] } }), 4000 + 10000 + 5000);
  assert.equal(createReader({ ANTHROPIC_API_KEY: 'k' }).dailyCapMicros, 25_000_000, 'the cap is $25 a day unless set');
  assert.equal(createReader({ ANTHROPIC_API_KEY: 'k', READER_DAILY_CAP_USD: '40' }).dailyCapMicros, 40_000_000);

  const db = await freshDb();
  // Each read here "costs" $20 against a $25 cap: the first two go ahead ($0, then $20 spent), the third is refused.
  const reader = { configured: true, dailyCapMicros: 25_000_000, read: async () => ({ ...draftFrom(READ), costMicros: 20_000_000 }) };
  const { app, call } = testApp(db, { alice: person('alice'), bob: person('bob') }, { reader });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const scan = (who) => app.request('/api/supplier-receipts/scan', { method: 'POST', headers: { 'x-test-user': who, 'content-type': 'application/octet-stream' }, body: JPEG });
  const first = await scan('alice');
  assert.equal(first.status, 200);
  assert.equal((await first.json()).costMicros, undefined, 'the cost is not sent to the browser');
  assert.equal((await scan('bob')).status, 200);
  const third = await scan('alice');
  assert.equal(third.status, 429);
  assert.equal((await third.json()).error, 'reader_cap');
  assert.equal((await scan('bob')).status, 429, 'the cap is one total: there is one bill');
});

test('security review fixes: guests cannot add costs, crew receipts are limited, failed reads count, markup stays with money people', async () => {
  const db = await freshDb();
  // A reader whose answer cannot be used: the service was still paid, and the error carries the cost.
  const reader = { configured: true, dailyCapMicros: 25_000_000, read: async () => { throw Object.assign(new Error('unreadable'), { costMicros: 15_000_000 }); } };
  const { app, call } = testApp(db, { alice: person('alice'), carl: person('carl'), gina: person('gina') }, { reader });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'Job One' })).body;
  const crew = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: crew.token });
  const guest = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'gina@example.com', role: 'guest', projectId: job.id })).body;
  assert.equal((await call('gina', 'POST', '/api/invitations/accept', { token: guest.token })).status, 200);
  const receipt = { supplier: 'Store', date: '2026-12-05', totalCents: 5000, taxCents: 0, lines: [{ description: 'Thing', qty: 1, unitCents: 5000 }], projectId: job.id, newCost: { paidBy: '' } };

  assert.equal((await call('gina', 'POST', '/api/supplier-receipts', receipt)).status, 403, 'an outside collaborator cannot add a cost');
  assert.equal((await call('carl', 'POST', '/api/supplier-receipts', { ...receipt, totalCents: 1_000_001 })).status, 400, 'crew cannot send a receipt over $10,000');
  assert.equal((await call('carl', 'POST', '/api/supplier-receipts', receipt)).status, 200);
  assert.equal((await call('alice', 'GET', `/api/projects/${job.id}/costs`)).body.length, 1, 'only the allowed receipt became a cost');

  assert.equal((await call('carl', 'GET', '/api/supplier-receipts/reader')).body.markupPercent, undefined, 'crew are not told the markup');
  assert.equal((await call('alice', 'GET', '/api/supplier-receipts/reader')).body.markupPercent, 10);

  // A failed read at $15 still counts: it reaches this company's share of the day (60% of the $25 cap, $15), so the
  // next is refused before it is sent.
  const scan = () => app.request('/api/supplier-receipts/scan', { method: 'POST', headers: { 'x-test-user': 'alice', 'content-type': 'application/octet-stream' }, body: JPEG });
  assert.equal((await scan()).status, 500);
  assert.equal((await scan()).status, 429, 'failed reads count toward the cap');
  const used = (await db.query('SELECT reads, cost_micros::float8 AS cost FROM reader_usage')).rows[0];
  assert.deepEqual([used.reads, used.cost], [1, 15_000_000], 'holds are settled to the real cost');
});

test('one company cannot use up the whole day of reading, and a big PDF reserves more than a picture', async () => {
  const db = await freshDb();
  const costs = [];
  const reader = {
    configured: true, dailyCapMicros: 25_000_000,
    readQuote: async () => ({ prices: {}, exclusions: '', scheduleWeeks: null, totalCents: 0, lumpSum: false, costMicros: 4_000_000 }),
  };
  const { readCapped } = await import('../src/services/receipts.js');
  const { withSystem } = await import('../src/db/tenant.js');
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob') }, { reader });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const [a, b] = (await db.query('SELECT id FROM companies ORDER BY created_at')).rows.map((r) => r.id);
  const sys = (fn) => withSystem(db, fn);
  const pdf = new Uint8Array(3 * 1_048_576);
  const read = (companyId) => readCapped(sys, reader, companyId, pdf, 'application/pdf', () => reader.readQuote()).then(() => 'ok', (e) => e.code ?? e.message);
  // $4 a read: Alpha's share is 60% of $25 = $15, so its fourth read ($12 used, plus the hold) is the last allowed.
  for (let i = 0; i < 4; i += 1) costs.push(await read(a));
  costs.push(await read(a));
  assert.deepEqual(costs, ['ok', 'ok', 'ok', 'ok', 'reader_cap']);
  // Beta still has its own room.
  assert.equal(await read(b), 'ok');
  // While a 3 MB PDF read is running its hold is $0.25 + 3 x $0.15 = $0.70, not the $0.25 of a picture.
  let seen = null;
  await readCapped(sys, reader, b, pdf, 'application/pdf', async () => { seen = (await db.query('SELECT cost_micros::float8 AS c FROM reader_usage WHERE company_id = $1', [b])).rows[0].c; return { costMicros: 0 }; });
  assert.equal(seen, 4_000_000 + 700_000);
});

test('someone limited to assigned jobs never holds money rights, even if granted', async () => {
  const { effectivePermissions } = await import('../src/permissions.js');
  assert.ok(effectivePermissions('crew', ['financials.view', 'financials.edit'], 'all').includes('financials.view'));
  assert.ok(!effectivePermissions('crew', ['financials.view', 'financials.edit'], 'assigned').some((p) => p.startsWith('financials.')));
});

test('a supplier opens to every purchase: job, who added it, items with quantity, card charges; a receipt paid by card shows once', async () => {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const a = (await call('alice', 'POST', '/api/projects', { name: 'UPS 6842' })).body;
  const b = (await call('alice', 'POST', '/api/projects', { name: 'UPS 8166' })).body;
  await call('alice', 'POST', '/api/supplier-receipts', { supplier: 'Ferguson Ent', date: '2026-11-03', totalCents: 3514, taxCents: 0, projectId: a.id, lines: [{ description: '12 gauge wire', qty: 2, unitCents: 1757 }] });
  const co = (await db.query("SELECT id FROM companies WHERE name = 'Alpha Builders'")).rows[0].id;
  const charge = (date, text, cents, project, receipt) => db.query(
    'INSERT INTO card_charges (company_id, project_id, charge_date, description, category, project_text, has_receipt, amount_cents) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [co, project, date, text, 'Materials', project ? '' : 'Shop', receipt, cents]);
  await charge('2026-11-04', 'FERGUSON ENT 3391 YUMA AZ', 3514, a.id, true); // the receipt above, paid by card
  await charge('2026-10-20', 'FERGUSON ENT 3391 YUMA AZ', 120000, b.id, false);
  await charge('2026-10-01', 'FERGUSON ENT 3391 YUMA AZ', 5000, null, false);
  const fer = (await call('alice', 'GET', '/api/items')).body.suppliers.find((s) => s.name === 'Ferguson Ent');
  assert.deepEqual(fer.purchases.map((p) => [p.date, p.kind, p.jobName, p.cents, p.card]), [
    ['2026-11-03', 'receipt', 'UPS 6842', 3514, true],
    ['2026-10-20', 'card', 'UPS 8166', 120000, true],
    ['2026-10-01', 'card', 'Shop', 5000, true],
  ]);
  assert.deepEqual(fer.purchases[0].items, [{ name: '12 gauge wire', qty: 2, unitCents: 1757 }]);
  assert.ok(fer.purchases[0].addedBy, 'who added the receipt');
  assert.deepEqual(fer.byJob.map((t) => [t.label, t.cents]), [['UPS 8166', 120000], ['Shop', 5000], ['UPS 6842', 3514]]);
});

test('suppliers fall into categories by name or by their charges; a money editor can move one and put it back', async () => {
  const { autoCategory } = await import('../src/services/supplier-categories.js');
  assert.equal(autoCategory('Comfort Inn'), 'Hotels');
  assert.equal(autoCategory('Lacofd-prv Fees'), 'Permit Fees');
  assert.equal(autoCategory('City Of'), 'Permit Fees');
  assert.equal(autoCategory('Bldgpermcv Chula'), 'Permit Fees');
  assert.equal(autoCategory('Foundation Bldg', [{ category: 'Material' }]), 'Materials & Supplies');
  assert.equal(autoCategory('Super', [{ category: 'Lodging' }, { category: 'LODGING' }]), 'Hotels', 'by what its charges are filed under');
  assert.equal(autoCategory('Chicos Pizza', [{ category: 'Fuel' }]), 'Meals', 'the name wins over a slip in the sheet');
  assert.equal(autoCategory('Mario\'s Tree'), 'Other');

  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), carl: person('carl') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'carl@example.com', role: 'crew' })).body;
  await call('carl', 'POST', '/api/invitations/accept', { token: inv.token });
  await call('alice', 'POST', '/api/supplier-receipts', { supplier: 'Primary Color', date: '2026-12-05', totalCents: 5000, taxCents: 0, lines: [{ description: 'Paint', qty: 1, unitCents: 5000 }] });
  const pc = async () => (await call('alice', 'GET', '/api/items')).body.suppliers.find((s) => s.name === 'Primary Color');
  assert.deepEqual([(await pc()).category, (await pc()).categoryChosen], ['Other', false]);
  assert.ok((await call('alice', 'GET', '/api/items')).body.categories.includes('Hotels'));
  assert.equal((await call('carl', 'PUT', '/api/suppliers/category', { key: (await pc()).key, category: 'Materials & Supplies' })).status, 403);
  assert.equal((await call('alice', 'PUT', '/api/suppliers/category', { key: (await pc()).key, category: 'Not a category' })).status, 400);
  assert.equal((await call('alice', 'PUT', '/api/suppliers/category', { key: (await pc()).key, name: 'Primary Color', category: 'Materials & Supplies' })).status, 200);
  assert.deepEqual([(await pc()).category, (await pc()).categoryChosen], ['Materials & Supplies', true]);
  assert.equal((await call('alice', 'PUT', '/api/suppliers/category', { key: (await pc()).key, category: '' })).status, 200);
  assert.deepEqual([(await pc()).category, (await pc()).categoryChosen], ['Other', false], 'back to automatic');
});
