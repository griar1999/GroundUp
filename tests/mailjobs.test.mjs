// tests/mailjobs.test.mjs
// Filing mail under a job (src/services/mailjobs.js): by the job's whole name, else its store number in the subject,
// then in the preview line, with the brand deciding between two jobs that share a number. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { jobFor, jobKey, numbersIn } from '../src/services/mailjobs.js';

const jobs = [['UPS 4418'], ['UPS 4592'], ['UPS 4417'], ['UPS 0250'], ['Little Caesars - 0250'], ['UPS 1450'], ['UPS 8466'], ['UPS 6626'], ['UPS 66260'], ['Westside remodel', '2601']]
  .map(([name, jobNumber = ''], i) => ({ id: `j${i}`, name, jobNumber }));
const job = (subject, snippet = '', addresses = []) => jobFor(jobs, { subject, snippet, addresses })?.name ?? null;

test('store numbers in the subject, as the owner\'s mail writes them', () => {
  assert.equal(job('RE: The UPS Store 4418 San Dimas, CA – Permitting'), 'UPS 4418');
  assert.equal(job('RE: TUPSS 4592 San Francisco, CA – Pre-Construction Vendors & Fixtures'), 'UPS 4592');
  assert.equal(job('4417 Westchester, CA - Permitting Assistance'), 'UPS 4417');
  assert.equal(job('Updated Change Order Request UPS Store #1450 remodel - faulty mailbox'), 'UPS 1450');
  assert.equal(job('The UPS Store 8466| Camp Pendleton, CA- Military Base- Construction Estimate Request'), 'UPS 8466');
  assert.equal(job('UPS 66260 floor'), 'UPS 66260', 'the whole name, the longest first');
  assert.equal(job('Job 2601 schedule'), 'Westside remodel', 'the job number when the job has one');
});

test('the brand decides between two jobs with one number; nothing is guessed', () => {
  assert.equal(job('TUPSS 0250 Chula Vista, CA - Construction Punch List'), 'UPS 0250');
  assert.equal(job('Store 0250 punch items', '', ['franchise@littlecaesars.com']), 'Little Caesars - 0250', 'the senders\' address names the brand');
  assert.equal(job('Store 0250 punch items'), null, 'two jobs, no brand: no label');
  assert.equal(job('Punch list', 'Following up on the permit card for 4592'), 'UPS 4592', 'the preview line when the subject names no store');
  assert.equal(job('UPS Store Alhambra', 'Our past work: stores 4418, 4592 and 1450'), null, 'a list of several jobs files under none');
  assert.equal(job('UPS 4418 and 4418 again'), 'UPS 4418', 'the same job twice is still one job');
});

test('numbers that are not store numbers', () => {
  assert.equal(job('Invoice INV-91157-5 for Aydan Mistry'), null);
  assert.equal(job('UPS Store Alhambra'), null);
  assert.deepEqual(numbersIn('Due 12/23, $1,450.00 at 10:30, call 805-555-1234, store #4418'), ['4418']);
  assert.deepEqual(jobKey({ name: 'Little Caesars - 0005' }), { number: '5', brand: 'littlecaesars' });
});
