// Estimates (src/services/estimates.js, 0028): the bid for a job on the
// client's form. Who may see and change it (it is money), that it never
// crosses companies, that the form's lines stay whole, and that an Excel bid
// is matched to the right lines even where the form repeats a category name.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, testApp, person } from './helpers.mjs';
import { TEMPLATES } from '../src/services/estimates.js';

async function setup() {
  const db = await freshDb();
  const { call } = testApp(db, { alice: person('alice'), bob: person('bob'), pam: person('pam') });
  await call('alice', 'POST', '/api/signup', { companyName: 'Alpha Builders' });
  await call('bob', 'POST', '/api/signup', { companyName: 'Beta Construction' });
  const inv = (await call('alice', 'POST', '/api/invitations', { mobile: '5035550100', email: 'pam@example.com', role: 'pm' })).body;
  await call('pam', 'POST', '/api/invitations/accept', { token: inv.token });
  const job = (await call('alice', 'POST', '/api/projects', { name: 'UPS 5176' })).body;
  return { call, at: `/api/projects/${job.id}/estimate` };
}

test('an estimate starts from the client form and is money: owner only, one company only', async () => {
  const { call, at } = await setup();
  const none = (await call('alice', 'GET', at)).body;
  assert.equal(none.estimate, null);
  assert.deepEqual(none.templates.map((t) => t.key), ['ups-laser-lite', 'blank']);
  assert.equal((await call('alice', 'POST', at, { template: 'nope' })).status, 400);
  // A project manager runs jobs but does not see money; another company sees no such job.
  assert.equal((await call('pam', 'GET', at)).status, 403);
  assert.equal((await call('pam', 'POST', at, { template: 'blank' })).status, 403);
  assert.equal((await call('bob', 'POST', at, { template: 'blank' })).status, 404);

  assert.equal((await call('alice', 'POST', at, { template: 'ups-laser-lite' })).status, 204);
  assert.equal((await call('alice', 'POST', at, { template: 'blank' })).status, 409);
  const e = (await call('alice', 'GET', at)).body.estimate;
  assert.equal(e.lines.length, TEMPLATES['ups-laser-lite'].lines.length);
  assert.deepEqual([e.templateName, e.kind, e.totalCents, e.lines[0].category, e.lines[0].item], ['UPS Laser Lite form', 'budget', 0, 'Demolition', 'Dumpster Cost and Permit']);
  assert.equal((await call('bob', 'GET', at)).body.estimate, null);
  assert.equal((await call('bob', 'PUT', `${at}/lines/${e.lines[0].id}`, { bidCents: 1 })).status, 404);
  assert.equal((await call('pam', 'PUT', `${at}/lines/${e.lines[0].id}`, { bidCents: 1 })).status, 403);

  assert.equal((await call('alice', 'PUT', `${at}/lines/${e.lines[0].id}`, { bidCents: 330000, comment: '  Dumpster and   haul-off permit ' })).status, 204);
  assert.equal((await call('alice', 'PUT', `${at}/lines/${e.lines[0].id}`, { bidCents: -5 })).status, 400);
  assert.equal((await call('alice', 'PUT', `${at}/lines/${e.lines[0].id}`, { bidCents: 10.5 })).status, 400);
  assert.equal((await call('alice', 'PUT', at, { kind: 'firm', sizeSf: 1621, dueDate: '2026-12-09' })).status, 204);
  assert.equal((await call('alice', 'PUT', at, { kind: 'maybe' })).status, 400);
  // The company's own line goes next to its category; only such lines can be removed.
  assert.equal((await call('alice', 'POST', `${at}/lines`, { category: 'Demolition', item: 'Asbestos survey', bidCents: 50000 })).status, 204);
  const after = (await call('alice', 'GET', at)).body.estimate;
  // The form's markup lines follow the company's rules (0053): job site material & labor 1,621 SF x $12.50 =
  // $20,262.50; overhead & profit 15% of the rest is under its $10,000 minimum.
  assert.deepEqual([after.kind, after.sizeSf, after.dueDate, after.totalCents], ['firm', 1621, '2026-12-09', 380000 + 2026250 + 1000000]);
  assert.deepEqual(after.lines.slice(0, 4).map((l) => [l.item, l.bidCents, l.custom]), [['Dumpster Cost and Permit', 330000, false], ['Additional Demolition Requirements', 0, false], ['Asbestos survey', 50000, true], ['New Panel (if required per code/requirement)', 0, false]]);
  assert.equal(after.lines[0].comment, 'Dumpster and haul-off permit');
  // The Jobs cards read one line per estimate; not for people without money, not across companies.
  assert.deepEqual((await call('alice', 'GET', '/api/estimates')).body.map((r) => [r.kind, r.dueDate, r.totalCents]), [['firm', '2026-12-09', 3406250]]);
  assert.equal((await call('pam', 'GET', '/api/estimates')).status, 403);
  assert.deepEqual((await call('bob', 'GET', '/api/estimates')).body, []);
  assert.equal((await call('alice', 'DELETE', `${at}/lines/${after.lines[0].id}`)).status, 409);
  assert.equal((await call('alice', 'DELETE', `${at}/lines/${after.lines[2].id}`)).status, 204);
  assert.equal((await call('pam', 'DELETE', at)).status, 403);
  assert.equal((await call('alice', 'DELETE', at)).status, 204);
  assert.equal((await call('alice', 'GET', at)).body.estimate, null);
});

test('an Excel bid is matched in form order, with nothing dropped', async () => {
  const { call, at } = await setup();
  assert.equal((await call('alice', 'POST', `${at}/import`, { rows: [{ category: 'Demolition', item: 'x', bidCents: 1 }] })).status, 404);
  await call('alice', 'POST', at, { template: 'ups-laser-lite' });
  const rows = [
    { category: 'Demolition', item: 'Dumpster Cost and Permit', bidCents: 330000, comment: 'Dumpster and haul-off permit' },
    { category: 'Demolition', item: 'Additional Demolition Requirements:      (note in comments type of demo)', bidCents: 650000, comment: 'BUDGET - demo' },
    { category: 'HVAC', item: 'Relo thermostat   (where required)', bidCents: 15000, comment: '' },
    // "Ceiling" and "Miscellaneous" appear in more than one section of the form.
    { category: 'Ceiling', item: 'New Tiles (Armstrong Dune)', bidCents: 150000, comment: '' },
    { category: 'Miscellaneous', item: 'Miscellaneous', bidCents: 0, comment: 'n/a' },
    { category: 'Ceiling', item: 'Digital Monitor Header Installation', bidCents: 100000, comment: '' },
    { category: 'Miscellaneous', item: 'Miscellaneous', bidCents: 0, comment: 'n/a' },
    { category: 'Miscellaneous', item: 'Miscellaneous', bidCents: 100000, comment: 'Project management' },
    { category: 'Signage', item: 'Blade sign', bidCents: 25000, comment: '' },
    { category: 'Signage', item: 'Nothing', bidCents: 0, comment: '' },
  ];
  assert.equal((await call('pam', 'POST', `${at}/import`, { rows })).status, 403);
  assert.deepEqual((await call('alice', 'POST', `${at}/import`, { rows, sizeSf: 1621 })).body, { matched: 8, added: 1 });
  const e = (await call('alice', 'GET', at)).body.estimate;
  // The file had no markup rows, so the markup lines kept following the rules ($20,262.50 + $10,000).
  assert.deepEqual([e.totalCents, e.sizeSf], [1370000 + 2026250 + 1000000, 1621]);
  const got = (section, category, item) => e.lines.find((l) => l.section === section && l.category === category && l.item.startsWith(item));
  assert.equal(got('Vanilla Shell / Preparation', 'Demolition', 'Additional').comment, 'BUDGET - demo');
  assert.equal(got('Vanilla Shell / Preparation', 'Ceiling', 'New Tiles').bidCents, 150000);
  assert.equal(got('Installation / General Construction', 'Ceiling', 'Digital').bidCents, 100000);
  assert.equal(got('Vanilla Shell / Preparation', 'Miscellaneous', 'Misc').bidCents, 0);
  assert.equal(got('Miscellaneous', 'Miscellaneous', 'Misc').comment, 'Project management');
  assert.equal(e.lines.find((l) => l.item === 'Blade sign').custom, true);
  assert.equal((await call('alice', 'POST', `${at}/import`, { rows: [] })).status, 400);
});
