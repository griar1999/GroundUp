// tests/mailhints.test.mjs
// The Mail list's hints (src/services/mailhints.js): the badge kind, the date tile for deliveries, meetings and the
// due date of a Tectura invoice the mail names, and the invoice chip. Run with `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { findDate, hintsFor, invoiceNumbers } from '../src/services/mailhints.js';

const DEC15 = new Date('2026-12-15T21:00:00Z');

test('dates: month names, numbers and weekdays, in the year nearest after the email', () => {
  assert.equal(findDate('Expected by Tue, Jan 14', DEC15), '2027-01-14', 'January after a December email is next year');
  assert.equal(findDate('Delivery scheduled Dec 22', DEC15), '2026-12-22');
  assert.equal(findDate('arrives December 18th, 2026', DEC15), '2026-12-18');
  assert.equal(findDate('pick-up 12/19', DEC15), '2026-12-19');
  assert.equal(findDate('on 1/5/27', DEC15), '2027-01-05');
  assert.equal(findDate('see you Thursday', DEC15), '2026-12-17', 'the next Thursday after Tuesday Dec 15');
  assert.equal(findDate('nothing here', DEC15), null);
  assert.equal(findDate('Feb 30', DEC15), null, 'no such day');
});

test('kinds, the date tile and the invoice chip', () => {
  const at = DEC15.toISOString();
  const order = hintsFor({ subject: 'Order confirmation for UA', snippet: 'Thanks for your order. Expected by Tue, Jan 14', at });
  assert.deepEqual([order.kind, order.date], ['delivery', { day: '2027-01-14', word: 'Delivery' }]);
  const meet = hintsFor({ subject: 'Invitation: Site walkthrough @ Thu Dec 17, 2026 2pm', snippet: '', at });
  assert.deepEqual([meet.kind, meet.date], ['meeting', { day: '2026-12-17', word: 'Meeting' }]);
  assert.equal(hintsFor({ subject: 'Security alert: new sign-in', snippet: 'A new device signed in', at }).kind, 'security');
  assert.equal(hintsFor({ subject: 'Lunch?', snippet: 'Free on Friday', at }).date, null, 'a date not tied to a delivery or meeting is not shown');
  assert.deepEqual(invoiceNumbers('Re: Invoice 12056 and invoice #1001'), [12056, 1001]);
  const invoices = new Map([[12056, { id: 'i1', number: 12056, dueOn: '2026-12-30', linkLive: true }]]);
  const paying = hintsFor({ subject: 'Re: Invoice 12056', snippet: "We'll pay Friday", at }, invoices);
  assert.deepEqual(paying, { kind: 'money', date: { day: '2026-12-30', word: 'Due' }, invoice: { id: 'i1', number: 12056, linkLive: true } });
  const paid = hintsFor({ subject: 'Invoice 12056', snippet: '', at }, new Map([[12056, { id: 'i1', number: 12056, dueOn: '2026-12-30', linkLive: false }]]));
  assert.equal(paid.date, null, 'no due tile once the invoice is paid or its link cancelled');
  assert.equal(hintsFor({ subject: 'Invoice 99999', snippet: '', at }, invoices).invoice, null, 'only the company\'s own invoices');
});
