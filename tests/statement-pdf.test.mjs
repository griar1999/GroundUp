// tests/statement-pdf.test.mjs
// The statement reader's rules (public/statement-pdf.js, statementFromText): given the words of a PDF and where
// they sit on the page, which lines are transactions, which way the money went, and which month it belongs to.
// The PDF library itself is exercised in the browser tests; here the positioned text is written out by hand.

import test from 'node:test';
import assert from 'node:assert/strict';
import { statementFromText } from '../public/statement-pdf.js';

/** A line of text as the reader receives it: words with a left and right edge (each given as [text, right edge]). */
const line = (...words) => words.map(([text, right]) => ({ text, x: right - text.length * 5, right }));

test('a statement closing in January keeps its December lines in the year before, and files itself under January', () => {
  const found = statementFromText([[
    line(['Statement period 12/16/2026 - 01/15/2027', 300]),
    line(['Beginning balance', 120], ['$1,000.00', 500]),
    line(['Ending balance', 120], ['$1,300.00', 500]),
    line(['Date', 40], ['Description', 150], ['Withdrawals', 380], ['Deposits', 450], ['Balance', 520]),
    line(['12/20', 40], ['DEPOSIT', 150], ['500.00', 450], ['1,500.00', 520]),
    line(['01/05', 40], ['RENT', 150], ['200.00', 380], ['1,300.00', 520]),
  ]], 'bank');
  assert.deepEqual(found.rows.map((r) => [r.date, r.amountCents]), [['2026-12-20', 50000], ['2027-01-05', -20000]]);
  assert.deepEqual([found.month, found.openingCents, found.closingCents], ['2027-01', 100000, 130000]);
});

test('with no column headings a running balance decides which way each amount went', () => {
  const found = statementFromText([[
    line(['Statement date 11/30/2026', 200]),
    line(['Opening balance', 120], ['2,000.00', 500]),
    line(['11/02', 40], ['PAYROLL', 150], ['750.00', 420], ['1,250.00', 500]),
    line(['11/09', 40], ['CLIENT PAYMENT', 150], ['900.00', 420], ['2,150.00', 500]),
  ]], 'bank');
  assert.deepEqual(found.rows.map((r) => r.amountCents), [-75000, 90000]);
});

test('a card statement: charges are money out, a payment printed with a minus or CR is money in', () => {
  const found = statementFromText([[
    line(['Closing date 11/28/2026', 200]),
    line(['Previous balance', 120], ['$400.00', 500]),
    line(['New balance', 120], ['$530.00', 500]),
    line(['11/03', 40], ['11/04', 80], ['SAMPLE SUPPLY CO', 220], ['330.00', 500]),
    line(['11/10', 40], ['11/10', 80], ['PAYMENT THANK YOU', 220], ['-200.00', 500]),
  ]], 'card');
  assert.deepEqual(found.rows.map((r) => [r.date, r.description, r.amountCents]), [['2026-11-03', 'SAMPLE SUPPLY CO', -33000], ['2026-11-10', 'PAYMENT THANK YOU', 20000]]);
  assert.equal(found.month, '2026-11');
});

test('bold headings printed several times over are read once; checks two to a line; the daily-balance table is not transactions', async () => {
  const { unbold } = await import('../public/statement-pdf.js');
  assert.equal(unbold('OTHER DEBITSOTHER DEBITSOTHER DEBITSOTHER DEBITS'), 'OTHER DEBITS');
  assert.equal(unbold('1,000.00'), '1,000.00');
  const bold = (text) => line([unbold(text.repeat(4)), 140]);
  const found = statementFromText([[
    line(['Statement Dates', 345], ['11/02/26', 399], ['thru', 426], ['11/30/26', 475]),
    line(['Previous Balance', 118], ['10,000.00', 248], ['Days in the statement period', 416], ['29', 475]),
    line(['2', 58], ['Deposits/Credits', 150], ['3,000.00', 248]),
    line(['Ending Balance', 107], ['11,925.00', 248]),
    bold('DEPOSITS AND OTHER CREDITS'),
    line(['Date', 53], ['Description', 145], ['Amount', 367]),
    line(['11/03', 58], ['Mobile Deposit', 216], ['2,500.00', 367]),
    line(['11/10', 58], ['Counter Deposit', 172], ['500.00', 367]),
    bold('OTHER DEBITS'),
    line(['Date', 53], ['Description', 145], ['Amount', 373]),
    line(['11/05', 58], ['PURCHASE SAMPLE SUPPLY', 232], ['125.00-', 373]),
    line(['Card 0000', 167]),
    bold('CHECKS IN NUMBER ORDER'),
    line(['Date', 53], ['Check No', 107], ['Amount', 253], ['Date', 281], ['Check No', 335], ['Amount', 481]),
    line(['11/06', 58], ['1041', 118], ['300.00', 237], ['11/12', 285], ['1043*', 350], ['650.00', 464]),
    line(['* Denotes missing check numbers', 169]),
    bold('DAILY BALANCE INFORMATION'),
    line(['Date', 53], ['Balance', 178], ['Date', 205], ['Balance', 329]),
    line(['11/03', 58], ['12,500.00', 172], ['11/05', 210], ['12,375.00', 323]),
  ], [
    line(['Check', 37], ['1041', 72], ['Date: 11/06', 109], ['Amount:', 136], ['$300.00', 166]),
  ]], 'bank');
  assert.deepEqual(found.rows.map((r) => [r.date, r.amountCents, r.checkNumber]), [['2026-11-03', 250000, ''], ['2026-11-10', 50000, ''], ['2026-11-05', -12500, ''], ['2026-11-06', -30000, '1041'], ['2026-11-12', -65000, '1043']]);
  assert.equal(found.rows[2].description, 'PURCHASE SAMPLE SUPPLY Card 0000');
  assert.deepEqual([found.month, found.openingCents, found.closingCents], ['2026-11', 1000000, 1192500]);
  assert.equal(found.openingCents + found.rows.reduce((n, r) => n + r.amountCents, 0), found.closingCents);
});
