// tests/mailjobs.test.mjs
// Filing mail under a job (src/services/mailjobs.js): by the job's whole name, else its store number in the subject,
// then in the preview line, with the brand deciding between two jobs that share a number; the same in a message's full
// text (quoted earlier mail cut); and which files of a conversation are saved to its job. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { jobFor, jobKey, numbersIn, jobInText, ownText, mailFiles, MIN_PHOTO_BYTES } from '../src/services/mailjobs.js';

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

test('the full text: own words only, one job or none', () => {
  const text = (t) => jobInText(jobs, ownText(t))?.name ?? null;
  assert.equal(text('Hi team,\nThe walk-through for The UPS Store #4418 is Friday.\nThanks'), 'UPS 4418');
  assert.equal(text('Please see attached.\n\nOn Tue, Dec 15, 2026 at 8:10 AM Sam <sam@example.com> wrote:\n> UPS 4592 permit'), null, 'quoted mail does not count');
  assert.equal(text('Store 4417 is done.\n-----Original Message-----\nFrom: x\nUPS 4592'), 'UPS 4417');
  assert.equal(text('Store 4417 is done.\nFrom: Sam Sample\nSent: Monday\nSubject: UPS 4592'), 'UPS 4417', 'an Outlook reply block');
  assert.equal(text('Our references: UPS 4418, UPS 4592.'), null, 'two jobs: none');
  assert.equal(text('UPS 66260 tile'), 'UPS 66260', 'a name inside a longer one is not a second job');
  assert.equal(text('Invoice $4418.00 due 12/18'), null, 'amounts and dates are not store numbers');
  assert.equal(jobInText(jobs, 'Store 0250 sign', ['ops@littlecaesars.com'])?.name, 'Little Caesars - 0250', 'the brand from the addresses');
});

test('which files of a conversation are saved to its job', () => {
  const file = (index, name, mime, size = 50000, cid = '') => ({ index, name, mime, size, cid, attachmentId: `a${index}` });
  const messages = [
    { id: 'm1', messageId: '<abc@mail.example.com>', html: '<img src="cid:logo1">', files: [
      file(0, 'INV-1001.pdf', 'application/pdf'), file(1, 'logo.png', 'image/png', 60000, 'logo1'), file(2, 'tiny.jpg', 'image/jpeg', MIN_PHOTO_BYTES - 1),
      file(3, 'site.jpg', 'image/jpeg'), file(4, 'quote.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), file(5, 'invite.ics', 'text/calendar'),
      file(6, 'huge.pdf', 'application/pdf', 26 * 1024 * 1024), file(7, 'scope.pdf', 'application/pdf')] },
    { id: 'm2', sent: true, messageId: '<mine@x>', files: [file(0, 'mine.pdf', 'application/pdf')] },
    { id: 'm3', draft: true, files: [file(0, 'draft.pdf', 'application/pdf')] },
  ];
  const picked = mailFiles(messages, 'Fixtures');
  assert.deepEqual(picked.map((p) => [p.file.name, p.kind, p.ref]), [
    ['INV-1001.pdf', 'invoice', 'abc@mail.example.com#0'], ['site.jpg', 'photo', 'abc@mail.example.com#3'],
    ['quote.xlsx', 'other', 'abc@mail.example.com#4'], ['scope.pdf', 'other', 'abc@mail.example.com#7']]);
  // A PDF in a conversation whose subject says invoice is an invoice.
  assert.equal(mailFiles(messages, 'Invoice 1001 for UPS 4418').find((p) => p.file.name === 'scope.pdf').kind, 'invoice');
});

test('a code with digits after letters is not a store number, and another brand\'s job is not matched (2026-12-17)', () => {
  const lc = [{ id: 'a', name: 'Little Caesars - 0002', jobNumber: '' }, { id: 'b', name: 'UPS 4418', jobNumber: '' }];
  assert.deepEqual(numbersIn('Due Diligence Report_TUPPS_8466_CWFUP0366 ref CWFUP0002'), ['8466']);
  assert.equal(jobInText(lc, 'TUPSS will now be working with a single vendor. Store 0002 opens soon.', ['jllamasgonzalez@upsstore.com']), null, 'a UPS e-mail does not file under a Little Caesars job by number');
  assert.equal(jobInText(lc, 'Little Caesars store 0002 sign permit'), lc[0], 'the brand named: still matched');
  assert.equal(jobInText(lc, 'Store 0002 sign permit'), lc[0], 'no brand named: matched by number as before');
});

test('Outlook signature pictures are not saved as site photos', () => {
  const m = { id: 'm1', messageId: '<a@b>', html: '', files: [
    { name: 'image003.png', mime: 'image/png', size: 35 * 1024, index: 0 },
    { name: 'image.png', mime: 'image/png', size: 102 * 1024, index: 1 },
    { name: 'image004.png', mime: 'image/png', size: 900 * 1024, index: 2 },
    { name: 'IMG_0231.jpeg', mime: 'image/jpeg', size: 60 * 1024, index: 3 },
  ] };
  assert.deepEqual(mailFiles([m]).map((w) => w.file.name), ['image004.png', 'IMG_0231.jpeg']);
});
