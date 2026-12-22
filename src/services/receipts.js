// src/services/receipts.js
// Receipts read from their photos, and what grows out of them: the Items
// directory, the Suppliers list, and the receipt lines a job has not billed
// yet (for change orders). Serves /api/supplier-receipts, /api/items, /api/suppliers
// and /api/projects/:id/receipt-items in src/app.js; shown by receiptSheet,
// itemsScreen and the change-order picker in public/app.js.
// Reads/writes: receipts, receipt_lines (0048). Reads: card_charges (the
// spreadsheet's card ledger, for the Suppliers list), projects.
//
// Business rules:
//   * Reading a photo is a suggestion, never a record: the AI service returns
//     what it sees and the person checks it on screen. Only what they save is
//     stored. A company with no reader set up types the lines by hand.
//   * The photo is sent to Anthropic's API to be read (the owner agreed,
//     2026-12-06). Nothing else about the job goes with it.
//   * The Items directory is the receipt lines grouped by item name (letters
//     and digits only, so "Thinset Mortar 50 lb" and "thinset mortar 50lb"
//     are one item): the latest price, who sold it, when, and how often.
//   * Suppliers are the stores on receipts plus the merchants of the card
//     ledger, brought to one spelling where their names agree.
//   * Amounts are whole US cents. A line's total is quantity x unit price,
//     rounded to the cent. Days are calendar days.
//
//   * Reading costs money on Metivo's one Anthropic account, so every read goes
//     through a daily cap (readCapped; table reader_usage, 0050): $25 a Pacific
//     day across all companies unless READER_DAILY_CAP_USD says otherwise.
//   * Mail's writing helper (writeMail, owner 2026-12-17) uses the same key and
//     the same daily cap. It sends only the words of the one e-mail being
//     written (see writeMail); its text goes back into the editor, never sent.
//
// Security: receipts are money (financials.view / financials.edit, checked by
// the routes and again by row-level security). The reader's key stays on the
// server; an unreadable or refused photo is an ordinary "could not read it".

import Anthropic from '@anthropic-ai/sdk';
import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { merchantOf } from './ledger.js';
import { autoCategory, chosenCategories, SUPPLIER_CATEGORIES } from './supplier-categories.js';

const invalid = (message) => new HttpError(400, 'invalid_receipt', message);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
// A submittal package can be long (100+ pages). The reading service takes a request of up to 32 MB, and the PDF
// grows by a third when encoded, so a package of up to 20 MB can be checked; a bigger one is checked in parts by
// the person (split it), and the page says so.
export const MAX_SUBMITTAL_READ_BYTES = 20 * 1024 * 1024;
// Pictures, and PDF invoices (a supplier's e-mailed invoice is as much a receipt as a photographed one).
const READABLE = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];

// What the reader must answer with. Money as decimal dollars (as printed); it is turned into cents here.
const RECEIPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['supplier', 'date', 'job', 'total', 'tax', 'lines'],
  properties: {
    supplier: { type: 'string', description: 'The store or supplier name as a person would say it, e.g. "Home Depot".' },
    date: { type: 'string', description: 'The purchase date as YYYY-MM-DD, or an empty string if it cannot be read.' },
    job: { type: 'string', description: 'The PO, job name or job number printed on the receipt (often beside "PO / Job Name"), or an empty string if none is printed.' },
    total: { type: 'number', description: 'The amount paid, in dollars.' },
    tax: { type: 'number', description: 'Sales tax in dollars, 0 if none is shown.' },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['description', 'quantity', 'unit_price'],
        properties: {
          description: { type: 'string', description: 'The item, in plain words, with its size if printed.' },
          quantity: { type: 'number' },
          unit_price: { type: 'number', description: 'Price of one, in dollars, before tax.' },
        },
      },
    },
  },
};

const cents = (dollars) => Math.max(0, Math.round(Number(dollars) * 100)) || 0;

// Limits on receipts sent in by people who may not change money (see POST /api/supplier-receipts in src/app.js).
export const CREW_RECEIPT_MAX_CENTS = 1_000_000;
export const CREW_RECEIPTS_A_DAY = 40;

// Dollars per million tokens [input, output], which is also millionths of a dollar per token. A model not listed
// (the API's own fallback after a refusal) is priced high on purpose, so the daily cap errs on the safe side.
const RATES = { 'claude-opus-5-5': [4, 20] };
const UNKNOWN_RATE = [10, 50];

/**
 * What one read cost, in millionths of a dollar, from the token counts on the response. With a fallback the
 * per-attempt list (usage.iterations) is the full account; otherwise the top-level usage is. Cached tokens are
 * counted at the full input price: slightly high, never low.
 */
export function costMicros(response) {
  const price = (u, model) => {
    const [inRate, outRate] = RATES[model] ?? UNKNOWN_RATE;
    const tokensIn = (Number(u?.input_tokens) || 0) + (Number(u?.cache_creation_input_tokens) || 0) + (Number(u?.cache_read_input_tokens) || 0);
    return tokensIn * inRate + (Number(u?.output_tokens) || 0) * outRate;
  };
  const attempts = Array.isArray(response?.usage?.iterations) && response.usage.iterations.length > 0 ? response.usage.iterations : null;
  return Math.round(attempts ? attempts.reduce((sum, a) => sum + price(a, a?.model ?? response.model), 0) : price(response?.usage, response?.model));
}

// What one read is assumed to cost while it is in flight (25 cents, well above a real read), in millionths of a dollar.
// What the reader returns for a subcontractor quote: per scope item a status and an amount in dollars, plus the
// quote's own exclusions, duration and total.
const QUOTE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items', 'exclusions', 'schedule_weeks', 'total'],
  properties: {
    items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['key', 'status', 'amount'], properties: { key: { type: 'string' }, status: { type: 'string', enum: ['priced', 'excluded', 'not_listed'] }, amount: { type: 'number' } } } },
    exclusions: { type: 'string' },
    schedule_weeks: { type: 'integer' },
    total: { type: 'number' },
  },
};

/**
 * What the reader said about a quote, as a draft bid the office checks before saving: prices in cents by scope key
 * (null = excluded; an item not listed is left out). A lump-sum quote is put on the first item and flagged, so
 * the office can split it. Anything odd is dropped, never an error.
 */
// The reader's check of a submittal package against its requirements (src/services/submittals.js).
const SUBMITTAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'items'],
  properties: {
    summary: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['requirement', 'status', 'found', 'page'],
        properties: {
          requirement: { type: 'string' },
          status: { type: 'string', enum: ['matches', 'differs', 'missing', 'unclear'] },
          found: { type: 'string' },
          page: { type: 'integer' },
        },
      },
    },
  },
};

/** The check as stored and shown: short texts, known statuses, at most 60 items. Anything odd is dropped. */
export function submittalCheckFrom(read) {
  const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const items = (Array.isArray(read?.items) ? read.items : []).slice(0, 60)
    .map((i) => ({ requirement: clip(i?.requirement, 300), status: ['matches', 'differs', 'missing', 'unclear'].includes(i?.status) ? i.status : 'unclear', found: clip(i?.found, 400), page: Number.isInteger(i?.page) && i.page > 0 && i.page < 10000 ? i.page : null }))
    .filter((i) => i.requirement);
  return { summary: clip(read?.summary, 600), items };
}

// The reader's answer to a question about plans (askPlans, the plan viewer's Ask).
const PLANS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'sheets', 'assumptions', 'confidence'],
  properties: {
    answer: { type: 'string' },
    sheets: { type: 'array', items: { type: 'string' } },
    assumptions: { type: 'array', items: { type: 'string' } },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
};

/** The answer as shown: plain text of bounded length, at most 12 sheets and 12 assumptions. */
export function plansAnswerFrom(read) {
  const clip = (v, n) => String(v ?? '').trim().slice(0, n);
  return {
    answer: clip(read?.answer, 4000),
    sheets: (Array.isArray(read?.sheets) ? read.sheets : []).map((x) => clip(x, 40)).filter(Boolean).slice(0, 12),
    assumptions: (Array.isArray(read?.assumptions) ? read.assumptions : []).map((x) => clip(x, 300)).filter(Boolean).slice(0, 12),
    confidence: ['high', 'medium', 'low'].includes(read?.confidence) ? read.confidence : 'low',
  };
}

export function quoteFrom(scope, read) {
  const keys = new Set(scope.map((x) => x.key));
  const prices = {};
  for (const it of Array.isArray(read?.items) ? read.items : []) {
    if (!keys.has(it?.key)) continue;
    if (it.status === 'excluded') prices[it.key] = null;
    else if (it.status === 'priced' && Number(it.amount) >= 0) prices[it.key] = Math.round(Number(it.amount) * 100);
  }
  const totalCents = Number(read?.total) > 0 ? Math.round(Number(read.total) * 100) : 0;
  const lumpSum = !Object.values(prices).some((v) => v !== null) && totalCents > 0 && scope.length > 0;
  if (lumpSum) prices[scope[0].key] = totalCents;
  const weeks = Number.isInteger(read?.schedule_weeks) && read.schedule_weeks >= 1 && read.schedule_weeks <= 520 ? read.schedule_weeks : null;
  return { prices, exclusions: String(read?.exclusions ?? '').trim().slice(0, 2000), scheduleWeeks: weeks, totalCents, lumpSum };
}

const HOLD_MICROS = 250_000;
// A PDF read (a whole plan set, a submittal package, a quote) can cost dollars, not cents, so its hold grows with the
// file: $0.25 plus $0.15 a megabyte (a 20 MB plan set holds $3.25). Settled to the real cost after the read (security
// review, 2026-12-10: a flat $0.25 hold let many big reads at once run far past the cap).
const holdFor = (bytes, mime) => (mime === 'application/pdf' ? HOLD_MICROS + Math.ceil((bytes?.length ?? 0) / 1_048_576) * 150_000 : HOLD_MICROS);

/** The Pacific calendar day, which is the day the cap counts by. */
const pacificDay = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/**
 * Reads one picture under the daily spending cap. The day's total (all companies: there is one Anthropic bill)
 * is checked first; at or over the cap the read is refused and the person types the receipt in. The cost of a
 * read that went ahead (or failed after being paid for) is then added to the company's row for the day.
 * @param sys runs a function as the system role (the usage table is closed to signed-in people)
 */
export async function readCapped(sys, reader, companyId, bytes, mime, run = () => reader.read(bytes, mime)) {
  const day = pacificDay();
  const cap = reader.dailyCapMicros ?? 25_000_000;
  // Each company's share of the day (security review, 2026-12-10: one company could use up every company's
  // reading): READER_COMPANY_DAILY_CAP_USD, or 60% of the overall cap.
  const companyCap = reader.companyCapMicros ?? Math.round(cap * 0.6);
  const hold = holdFor(bytes, mime);
  // A hold is written BEFORE the read and settled after it, in place of "check, read, then record": requests
  // arriving together each see the others' holds, so they cannot all slip under the cap at once.
  const total = (await sys(async (tx) => {
    await tx.query(
      `INSERT INTO reader_usage (company_id, day, reads, cost_micros) VALUES ($1, $2, 0, $3)
       ON CONFLICT (company_id, day) DO UPDATE SET cost_micros = reader_usage.cost_micros + EXCLUDED.cost_micros`,
      [companyId, day, hold],
    );
    return tx.query('SELECT COALESCE(sum(cost_micros), 0)::float8 AS n, COALESCE(sum(cost_micros) FILTER (WHERE company_id = $2), 0)::float8 AS mine FROM reader_usage WHERE day = $1', [day, companyId]);
  })).rows[0];
  const settle = (cost, reads) => sys((tx) => tx.query('UPDATE reader_usage SET reads = reads + $3, cost_micros = cost_micros - $4 + $5 WHERE company_id = $1 AND day = $2', [companyId, day, reads, hold, cost]));
  if (total.n - hold >= cap || total.mine - hold >= companyCap) {
    await settle(0, 0);
    throw new HttpError(429, 'reader_cap', 'Today’s limit for AI reading is reached. Type this one in, or try again tomorrow.');
  }
  try {
    const { costMicros: cost = 0, ...draft } = await run();
    await settle(cost, 1);
    return draft;
  } catch (err) {
    // A read that failed after the service answered was still paid for (the error carries its cost); one that never reached it cost nothing.
    await settle(Number(err?.costMicros) || 0, 1);
    throw err;
  }
}

/** What the reader said, as the shape the screen edits. Anything odd becomes blank, never an error. */
export function draftFrom(read) {
  const date = DAY.test(String(read?.date ?? '')) ? read.date : '';
  const lines = (Array.isArray(read?.lines) ? read.lines : []).slice(0, 200)
    .map((l) => ({ description: String(l?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200), qty: Number(l?.quantity) > 0 ? Math.round(Number(l.quantity) * 1000) / 1000 : 1, unitCents: cents(l?.unit_price) }))
    .filter((l) => l.description);
  // "job": what the receipt itself says it was bought for (a PO or job name); the screen uses it to pick the job, or asks.
  return { supplier: String(read?.supplier ?? '').replace(/\s+/g, ' ').trim().slice(0, 120), date, job: String(read?.job ?? '').replace(/\s+/g, ' ').trim().slice(0, 80), totalCents: cents(read?.total), taxCents: cents(read?.tax), lines };
}

/**
 * The receipt reader. `configured` is false until the company adds its Anthropic API key (Worker secret
 * ANTHROPIC_API_KEY); the screens then offer the form to type the lines by hand.
 * @param fetchFn only for tests: stands in for the network
 */
export function createReader(env = {}, fetchFn = undefined) {
  const key = env.ANTHROPIC_API_KEY;
  return {
    configured: Boolean(key),
    // The most reading may cost in one Pacific day, in millionths of a dollar: $25 unless the Worker variable READER_DAILY_CAP_USD says otherwise.
    dailyCapMicros: Math.round((Number(env.READER_DAILY_CAP_USD) > 0 ? Number(env.READER_DAILY_CAP_USD) : 25) * 1_000_000),
    // One company's most in a day (readCapped): READER_COMPANY_DAILY_CAP_USD, else 60% of the overall cap.
    companyCapMicros: Number(env.READER_COMPANY_DAILY_CAP_USD) > 0 ? Math.round(Number(env.READER_COMPANY_DAILY_CAP_USD) * 1_000_000) : undefined,
    /** @returns the draft receipt read from one picture (see draftFrom) */
    read: (bytes, mime) => ask(bytes, mime, {
      what: 'receipt',
      schema: RECEIPT_SCHEMA,
      system: 'You read photographed store receipts and invoices for a construction company. Report only what is printed. Do not invent lines; leave out discounts, subtotals, tax and payment lines from the item list. If a value cannot be read, use an empty string or 0.',
      prompt: 'Read this receipt.',
      shape: draftFrom,
    }),
    /**
     * A subcontractor's PDF quote read against a bid package's scope list (src/services/bids.js).
     * @returns { prices, exclusions, scheduleWeeks, totalCents, lumpSum } (see quoteFrom)
     */
    readQuote: (bytes, scope) => ask(bytes, 'application/pdf', {
      what: 'quote',
      schema: QUOTE_SCHEMA,
      system: 'You read subcontractor quotes for a construction company and match their prices to the company\'s scope list. Report only what the quote says. For each scope item give the price the quote shows for it (status priced), or status excluded when the quote says it is excluded or by others, or status not_listed when the quote does not mention it. Do not split one price across items. If the quote prices the whole scope as one lump sum, set every item to not_listed and give that sum as the total. Copy the quote\'s exclusions and qualifications as short plain text. schedule_weeks is the duration the quote states, in weeks, or 0.',
      prompt: `Scope items (key: name):\n${scope.map((x) => `${x.key}: ${x.name}`).join('\n')}\n\nRead this quote.`,
      shape: (read) => quoteFrom(scope, read),
    }),
    /**
     * A subcontractor's submittal package (a PDF) checked against what it must meet (src/services/submittals.js).
     * Only the package and the company's requirement text are sent; the person asked for the check.
     * @returns { summary, items: [{ requirement, status, found, page }] } (see submittalCheckFrom)
     */
    checkSubmittal: (bytes, { title, specSection, requirements }) => ask(bytes, 'application/pdf', {
      what: 'submittal',
      schema: SUBMITTAL_SCHEMA,
      maxBytes: MAX_SUBMITTAL_READ_BYTES,
      timeoutMs: 180_000,
      maxTokens: 16000,
      system: 'You review construction submittal packages for a general contractor. Compare the package to the requirements the contractor gives, one requirement at a time: make, model, size, rating, finish, color, quantity, standard. Report status matches when the package shows exactly what is required, differs when it shows something else (say what it shows), missing when the package does not cover it, unclear when it cannot be told. Give the page number of the package where you found it, or 0. Report only what the package says; do not judge anything the requirements do not ask. If no requirements are given, list the main products the package submits (make, model, size) as items with status unclear. The summary is two sentences at most, plain words.',
      prompt: `Submittal: ${specSection ? `${specSection} ` : ''}${title}\n\nRequirements:\n${requirements || '(none given)'}\n\nCheck this package.`,
      shape: submittalCheckFrom,
    }),
    /**
     * A question about a job's plans (the plan viewer's Ask, src/app.js POST /api/files/:id/ask). `bytes` is either
     * the whole plan set (a PDF) or a picture of one sheet, with `extra` pictures (the part the person is zoomed in
     * on, sharper). `context` is what the viewer knows: the sheet's scale and the measurements saved on it; `history`
     * the earlier questions and answers of this conversation. Only these go to the reading service.
     * @returns { answer, sheets, assumptions, confidence } (see plansAnswerFrom)
     */
    askPlans: (bytes, mime, { question, context = '', history = [], extra = [] }) => ask(bytes, mime, {
      what: 'plan',
      schema: PLANS_SCHEMA,
      maxBytes: mime === 'application/pdf' ? MAX_SUBMITTAL_READ_BYTES : MAX_RECEIPT_BYTES,
      timeoutMs: mime === 'application/pdf' ? 180_000 : 90_000,
      maxTokens: 12000,
      // Reading drawings and working out quantities takes more thought than reading a receipt.
      effort: 'medium',
      extra,
      system: [
        'You answer a construction contractor\'s questions about a job\'s approved plans, from the drawings given. Answer from what the drawings show: dimensions, notes, schedules, details, sheet references. Name the sheets (by sheet number, e.g. A2.1) you used.',
        'If the drawings do not show the answer, say so plainly and say where it would usually be found; never invent a dimension, product or note.',
        'For quantities (studs, drywall, paint, flooring, outlets and the like) give a first-pass estimate and show the method in a few lines: the lengths or areas used, spacing, waste factor, rounding. List every assumption. Say it is a starting point to check before ordering.',
        'Use the measurements and scale the contractor gives as true. Use feet and inches and square feet. Keep the answer short and practical; plain words, no markdown headings.',
        'confidence: high when the drawings state it directly, medium when worked out from them, low when they do not show it clearly.',
      ].join(' '),
      prompt: [
        context && `What the contractor has on this sheet:\n${context}`,
        history.length && `Earlier in this conversation:\n${history.map((x) => `Q: ${x.q}\nA: ${x.a}`).join('\n')}`,
        extra.length && 'The first picture is the whole sheet; the next is the part the contractor is zoomed in on, sharper.',
        `Question: ${question}`,
      ].filter(Boolean).join('\n\n'),
      shape: plansAnswerFrom,
    }),
    /**
     * Mail's writing helper (owner, 2026-12-17: "add Ai assistant to help compose emails"; src/app.js POST
     * /api/mail/assist). Writes or rewrites the text of one e-mail from what the person asks. Only what this e-mail
     * needs goes to the service: the person's request, the subject, who it is to, the text written so far and, for a
     * reply, the recent messages of that conversation (own words only). Nothing is sent or saved: the text comes back
     * into the person's editor, to check and change before they press Send.
     * @param mode 'write' (from the request), 'improve', 'shorter', 'formal', 'friendly'
     * @returns { subject, body } (see mailDraftFrom)
     */
    writeMail: ({ mode, instruction = '', subject = '', to = '', draft = '', conversation = '', sender = '', company = '' }) => ask(null, 'text/plain', {
      what: 'e-mail',
      schema: MAIL_SCHEMA,
      timeoutMs: 45_000,
      maxTokens: 4000,
      system: [
        `You write business e-mails for ${company || 'a construction company'}${sender ? `, as ${sender}` : ''}. The readers are clients, property managers, suppliers and subcontractors.`,
        'Write plain text paragraphs separated by a blank line: no markdown, no bullet symbols unless a short list truly helps, no subject line inside the body.',
        'Open with a short greeting using the recipient\'s first name when it is known ("Hello Johnny,"). End with a short closing line such as "Thank you," and stop there: never write a name, title, phone number or signature block, the app adds the sender\'s signature.',
        'Never invent facts: prices, amounts, dates, store numbers, addresses or promises the person did not give. Where a specific is needed and missing, leave a short placeholder in square brackets, like [date].',
        'Keep it clear, polite and brief; contractors read on phones. Write in the language of the request or the draft.',
        'subject: a short subject line when the e-mail has none yet, else repeat the given subject unchanged.',
      ].join(' '),
      prompt: [
        to && `To: ${to}`,
        `Subject: ${subject || '(none yet)'}`,
        conversation && `The conversation being answered (newest last):\n${conversation}`,
        draft && `The text written so far:\n${draft}`,
        {
          write: `Write the e-mail. What it should say: ${instruction || (conversation ? 'a helpful reply to the last message' : 'use the subject')}`,
          improve: `Improve the text written so far: fix spelling and grammar, make it clear and professional, keep its meaning, facts and length.${instruction ? ` Also: ${instruction}` : ''}`,
          shorter: `Make the text written so far shorter and to the point, keeping every fact and request.${instruction ? ` Also: ${instruction}` : ''}`,
          formal: `Rewrite the text written so far in a more formal, professional tone, keeping every fact.${instruction ? ` Also: ${instruction}` : ''}`,
          friendly: `Rewrite the text written so far in a warmer, friendlier tone, still professional, keeping every fact.${instruction ? ` Also: ${instruction}` : ''}`,
        }[mode],
      ].filter(Boolean).join('\n\n'),
      shape: mailDraftFrom,
    }),
    /**
     * Calendar's "Find dates in my email" (owner, 2026-12-22; src/services/maildates.js). Reads recent e-mails of the
     * person's own mailbox for scheduled work (deliveries, inspections, installs, walkthroughs, meetings, due dates)
     * and names each date found. Only the e-mails' subject, sender, date and own text are sent, with the company's
     * job names so a date can be put on its job. Nothing is saved: the person picks which dates to add.
     * @returns { items: [{ mail, title, date, time, job, quote }] } (see datesFrom)
     */
    findDates: ({ today, jobs, mails }) => ask(null, 'text/plain', {
      what: 'e-mail',
      schema: DATES_SCHEMA,
      timeoutMs: 90_000,
      maxTokens: 6000,
      system: [
        'You read a construction company\'s e-mails and pick out dates that belong on its work calendar: deliveries, installs, inspections, walkthroughs, meetings, site visits, crew or sub start dates, bid due dates and deadlines.',
        'Only dates the e-mail states or plainly means for a future or upcoming event (resolve words like "next Tuesday" or "Jan 7th" against the e-mail\'s own date). Leave out dates in signatures, past events already over, invoice dates and payment history.',
        'title: a short calendar title, like "Fixtures delivery" or "Final inspection", without the job name. date: YYYY-MM-DD. time: HH:MM 24-hour when the e-mail gives one, else empty. job: the key of the job the e-mail is about when it clearly matches one listed (by store or job number or name), else empty. mail: the key of the e-mail. quote: the few words of the e-mail that state the date, copied exactly.',
        'Never invent a date or a job. If an e-mail has no such date, give nothing for it.',
      ].join(' '),
      prompt: [
        `Today is ${today}.`,
        `Jobs (key: name):\n${jobs.map((j) => `${j.key}: ${j.name}`).join('\n') || '(none)'}`,
        ...mails.map((m) => `--- E-mail ${m.key} ---\nDate: ${m.date}\nFrom: ${m.from}\nSubject: ${m.subject}\n\n${m.text}`),
        'List the calendar dates in these e-mails.',
      ].join('\n\n'),
      shape: datesFrom,
    }),
  };

  // One read: a picture or PDF asked against a JSON schema, under the error wording below. `what` names the
  // paper in messages ("receipt", "quote").
  // extra: more pictures sent after the first, as [{ mime, bytes }] (each under the same size limit).
  async function ask(bytes, mime, { what, schema, system, prompt, shape, maxBytes = MAX_RECEIPT_BYTES, timeoutMs = 60_000, maxTokens = 8000, extra = [], effort = 'low' }) {
    if (!key) throw new HttpError(409, 'reader_off', bytes ? `Reading ${what}s is not set up yet.` : 'The AI helper is not set up yet.');
    // bytes null: a request in words only (the e-mail helper), with no picture or PDF to check or attach.
    if (bytes && !READABLE.includes(mime)) throw invalid(`Only a picture or a PDF of the ${what} can be read.`);
    if (bytes && bytes.length > maxBytes) throw invalid(`The file can be up to ${Math.round(maxBytes / 1024 / 1024)} MB to be read.`);
    for (const x of extra) if (!READABLE.includes(x.mime) || x.mime === 'application/pdf' || x.bytes.length > MAX_RECEIPT_BYTES) throw invalid('A picture can be up to 5 MB.');
    // A key that is not tied to one workspace must say which workspace to bill: its id (not a secret) is the
    // Worker variable ANTHROPIC_WORKSPACE_ID, sent as the anthropic-workspace-id header.
    const workspace = /^[A-Za-z0-9_-]{6,80}$/.test(String(env.ANTHROPIC_WORKSPACE_ID ?? '').trim()) ? String(env.ANTHROPIC_WORKSPACE_ID).trim() : '';
    const client = new Anthropic({ apiKey: key, ...(fetchFn ? { fetch: fetchFn } : {}), ...(workspace ? { defaultHeaders: { 'anthropic-workspace-id': workspace } } : {}), maxRetries: 1, timeout: timeoutMs });
    const base64 = (b) => { let bin = ''; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(bin); };
    const request = {
      model: 'claude-opus-5-5',
      max_tokens: maxTokens,
      output_config: { effort, format: { type: 'json_schema', schema } },
      system,
      messages: [{ role: 'user', content: [
        ...(bytes ? [{ type: mime === 'application/pdf' ? 'document' : 'image', source: { type: 'base64', media_type: mime, data: base64(bytes) } }] : []),
        ...extra.map((x) => ({ type: 'image', source: { type: 'base64', media_type: x.mime, data: base64(x.bytes) } })),
        { type: 'text', text: prompt },
      ] }],
    };
    // What went wrong, in words the person can act on. The service's own message is passed on (cut short): it
    // describes the request, never the key or the picture. Only the kind of failure goes to the log.
    const explain = (err) => {
      const said = String(err?.error?.error?.message ?? err?.message ?? '').replace(/\s+/g, ' ').slice(0, 160);
      console.error(`Reader failed (${what}): ${err?.status ?? 'no answer'} ${err?.error?.error?.type ?? err?.name ?? ''}`);
      if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new HttpError(502, 'reader_failed', `The ${what} reader’s key was not accepted. Check it in Cloudflare.`);
      if (/workspace/i.test(said) && /header|scoped/i.test(said)) return new HttpError(502, 'reader_failed', `The ${what} reader’s key needs its workspace named. Add ANTHROPIC_WORKSPACE_ID in Cloudflare (the workspace ID from the Claude site), or make a key inside a workspace.`);
      if (/credit balance|billing/i.test(said)) return new HttpError(502, 'reader_failed', 'The Anthropic account has no credit yet. Add credit under Billing on the Claude site, then try again.');
      if (err instanceof Anthropic.RateLimitError) return new HttpError(502, 'reader_failed', `The ${what} reader is busy. Try again in a minute.`);
      return new HttpError(502, 'reader_failed', `The ${what} could not be read (${err?.status ?? 'no answer'}${said ? `: ${said}` : ''}). Type it in, or try again.`);
    };
    let response;
    try {
      // If the model declines a picture, the API tries its own fallback instead of handing back a refusal.
      response = await client.beta.messages.create({ ...request, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    } catch (err) {
      // A request the service will not take in that form (an account without the fallback feature, say) is asked
      // once more in its plainest form before giving up. Money and key problems are not retried.
      if (!(err instanceof Anthropic.BadRequestError) || /credit balance|billing|workspace/i.test(String(err?.error?.error?.message ?? err?.message ?? ''))) throw explain(err);
      try { response = await client.messages.create(request); } catch (again) { throw explain(again); }
    }
    // From here on the read has been paid for, so even a failure carries its cost back to the daily cap.
    const failed = () => Object.assign(new HttpError(502, 'reader_failed', bytes ? `The ${what} could not be read. Type it in, or try another ${what === 'quote' ? 'file' : 'picture'}.` : 'The AI helper could not write that. Try asking another way.'), { costMicros: costMicros(response) });
    if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') throw failed();
    const text = response.content.find((block) => block.type === 'text')?.text ?? '';
    try { return { ...shape(JSON.parse(text)), costMicros: costMicros(response) }; } catch { throw failed(); }
  }
}

// "Find dates in my email": each date found, in the e-mail it came from.
const DATES_SCHEMA = {
  type: 'object',
  properties: { items: { type: 'array', items: { type: 'object', properties: {
    mail: { type: 'string' }, title: { type: 'string' }, date: { type: 'string' }, time: { type: 'string' }, job: { type: 'string' }, quote: { type: 'string' },
  }, required: ['mail', 'title', 'date', 'time', 'job', 'quote'], additionalProperties: false } } },
  required: ['items'],
  additionalProperties: false,
};

/** The dates found, trimmed; the caller checks each against the e-mails, the jobs and the calendar range. */
function datesFrom(read) {
  const cut = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  return { items: (Array.isArray(read?.items) ? read.items : []).slice(0, 60).map((x) => ({ mail: cut(x.mail, 10), title: cut(x.title, 120), date: cut(x.date, 10), time: cut(x.time, 5), job: cut(x.job, 10), quote: cut(x.quote, 200) })) };
}

// The e-mail helper's answer: a subject and the body as plain text.
const MAIL_SCHEMA = {
  type: 'object',
  properties: { subject: { type: 'string' }, body: { type: 'string' } },
  required: ['subject', 'body'],
  additionalProperties: false,
};

/** The helper's e-mail, trimmed to what the editor and Gmail take (subject one line, 250; body 20,000). */
function mailDraftFrom(read) {
  const body = String(read?.body ?? '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 20000);
  if (!body) throw new Error('empty');
  return { subject: String(read?.subject ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 250), body };
}

/** Checks what the person saved. @returns the clean receipt */
function cleanReceipt(input) {
  const supplier = String(input?.supplier ?? '').replace(/\s+/g, ' ').trim();
  if (supplier.length < 1 || supplier.length > 120) throw invalid('Enter the supplier.');
  if (!DAY.test(String(input?.date ?? ''))) throw invalid('Enter the receipt’s date.');
  const money = (value, what) => { if (!Number.isSafeInteger(value) || value < 0 || value > 100_000_000_000) throw invalid(`Enter ${what} as an amount.`); return value; };
  const lines = (Array.isArray(input?.lines) ? input.lines : []).map((l) => {
    const description = String(l?.description ?? '').replace(/\s+/g, ' ').trim();
    const qty = Number(l?.qty);
    if (description.length < 1 || description.length > 200) throw invalid('Every item needs a name.');
    if (!(qty > 0) || qty > 100000) throw invalid(`Enter how many of “${description}”.`);
    return { description, qty: Math.round(qty * 1000) / 1000, unitCents: money(l?.unitCents, `the price of “${description}”`) };
  });
  if (lines.length < 1 || lines.length > 200) throw invalid('A receipt needs 1 to 200 items.');
  return { supplier, date: input.date, totalCents: money(input?.totalCents, 'the receipt total'), taxCents: money(input?.taxCents ?? 0, 'the tax'), lines };
}

const RECEIPT_COLUMNS = `r.id, r.project_id AS "projectId", r.cost_id AS "costId", r.check_id AS "checkId", r.attachment_id AS "attachmentId", r.supplier,
  r.needs_review AS "needsReview", r.reimbursement,
  to_char(r.receipt_date, 'YYYY-MM-DD') AS date, r.total_cents::float8 AS "totalCents", r.tax_cents::float8 AS "taxCents"`;
const LINE_COLUMNS = `l.id, l.receipt_id AS "receiptId", l.description, l.qty::float8 AS qty, l.unit_cents::float8 AS "unitCents", l.payment_id AS "paymentId"`;

/**
 * Saves a checked receipt with its lines. `link` says what it belongs to: { projectId, costId, checkId, attachmentId },
 * each optional and each checked against what this person can see (row-level security hides the rest).
 */
export async function saveReceipt(tx, ctx, input, link = {}, flags = {}) {
  const r = cleanReceipt(input);
  const owned = async (table, id) => { if (id == null) return null; if (!UUID.test(String(id)) || (await tx.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rows.length === 0) throw invalid('That receipt’s job, cost or photo was not found.'); return id; };
  const projectId = await owned('projects', link.projectId);
  const costId = await owned('project_costs', link.costId);
  const checkId = await owned('checks', link.checkId);
  const attachmentId = await owned('attachments', link.attachmentId);
  const { rows } = await tx.query(
    `INSERT INTO receipts (company_id, project_id, cost_id, check_id, attachment_id, supplier, receipt_date, total_cents, tax_cents, created_by, needs_review, reimbursement)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    // needs_review: saved by someone who may not change money (0049). reimbursement: the sender paid and is owed it back.
    [ctx.companyId, projectId, costId, checkId, attachmentId, r.supplier, r.date, r.totalCents, r.taxCents, ctx.userId, flags.review === true, flags.reimbursement === true],
  );
  let order = 0;
  for (const l of r.lines) {
    await tx.query('INSERT INTO receipt_lines (company_id, receipt_id, description, qty, unit_cents, sort_order) VALUES ($1, $2, $3, $4, $5, $6)', [ctx.companyId, rows[0].id, l.description, l.qty, l.unitCents, order]);
    order += 1;
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'receipt.saved', target: `${r.supplier} ${r.date}`.slice(0, 200), detail: { lines: r.lines.length } });
  return getReceipt(tx, rows[0].id);
}

export async function getReceipt(tx, id) {
  const receipt = (await tx.query(`SELECT ${RECEIPT_COLUMNS} FROM receipts r WHERE r.id = $1`, [id])).rows[0];
  if (!receipt) throw new HttpError(404, 'receipt_not_found');
  receipt.lines = (await tx.query(`SELECT ${LINE_COLUMNS} FROM receipt_lines l WHERE l.receipt_id = $1 ORDER BY l.sort_order`, [id])).rows;
  return receipt;
}

/** Receipts waiting for an owner or the office to look over, newest first, with the job and who sent each in. */
export async function toReview(tx) {
  return (await tx.query(
    `SELECT ${RECEIPT_COLUMNS}, p.name AS "jobName", u.full_name AS "sentBy"
       FROM receipts r LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN users u ON u.id = r.created_by
      WHERE r.needs_review ORDER BY r.created_at DESC`,
  )).rows;
}

/** Marks a receipt looked over. */
export async function markReviewed(tx, ctx, id) {
  const { rows } = await tx.query('UPDATE receipts SET needs_review = false WHERE id = $1 RETURNING supplier', [id]);
  if (rows.length === 0) throw new HttpError(404, 'receipt_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'receipt.reviewed', target: rows[0].supplier });
}

/** Removes a receipt and its lines (not the cost, the check or the photo). Items already on a change order stay on it. */
export async function deleteReceipt(tx, ctx, id) {
  const { rows } = await tx.query('DELETE FROM receipts WHERE id = $1 RETURNING supplier', [id]);
  if (rows.length === 0) throw new HttpError(404, 'receipt_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'receipt.removed', target: rows[0].supplier });
}

/** A job's receipts (which cost or photo already has one), and its lines not yet on a change order. */
export async function jobReceipts(tx, projectId) {
  if ((await tx.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) throw new HttpError(404, 'project_not_found');
  const receipts = (await tx.query(`SELECT ${RECEIPT_COLUMNS} FROM receipts r WHERE r.project_id = $1 ORDER BY r.receipt_date, r.created_at`, [projectId])).rows;
  const lines = (await tx.query(
    `SELECT ${LINE_COLUMNS}, r.supplier, to_char(r.receipt_date, 'YYYY-MM-DD') AS date
       FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id WHERE r.project_id = $1 ORDER BY r.receipt_date, r.created_at, l.sort_order`,
    [projectId],
  )).rows;
  // The company's usual markup on materials, as the starting figure when items go on a change order.
  const markupPercent = (await tx.query('SELECT markup_percent::float8 AS m FROM companies')).rows[0]?.m ?? 10;
  return { receipts, lines, markupPercent };
}

/** A name reduced to letters and digits, so small differences in typing do not make two items (or two suppliers). */
const keyOf = (text) => String(text ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Sums purchases by a label: [{ label, cents, count }], biggest first. */
function totalsBy(purchases, labelOf) {
  const out = new Map();
  for (const p of purchases) {
    const label = labelOf(p);
    const t = out.get(label) ?? { label, cents: 0, count: 0 };
    t.cents += p.cents;
    t.count += 1;
    out.set(label, t);
  }
  return [...out.values()].sort((a, b) => b.cents - a.cents);
}

/** The Items directory and the Suppliers list (see the rules at the top). */
export async function directory(tx) {
  const lines = (await tx.query(
    `SELECT l.description, l.qty::float8 AS qty, l.unit_cents::float8 AS "unitCents", r.supplier, to_char(r.receipt_date, 'YYYY-MM-DD') AS date,
            r.project_id AS "projectId", p.name AS "jobName"
       FROM receipt_lines l JOIN receipts r ON r.id = l.receipt_id LEFT JOIN projects p ON p.id = r.project_id
      ORDER BY r.receipt_date, r.created_at, l.sort_order`,
  )).rows;
  const items = new Map();
  const suppliers = new Map();
  const supplier = (name) => { const k = keyOf(name); if (!suppliers.has(k)) suppliers.set(k, { key: k, name, receipts: 0, items: new Set(), spentCents: 0, lastDate: '', cardCharges: 0, purchases: [] }); return suppliers.get(k); };
  for (const l of lines) {
    // Lines come oldest first, so the last one seen for an item is its latest price.
    const k = keyOf(l.description);
    const item = items.get(k) ?? { name: l.description, times: 0, purchases: [] };
    // Every time it was bought (owner, 2026-12-14: tap an item bought more than once to see when, for which job and at
    // what price). Newest first.
    const purchase = { date: l.date, supplier: l.supplier, projectId: l.projectId, jobName: l.jobName ?? '', qty: l.qty, unitCents: l.unitCents };
    items.set(k, { ...item, key: k, name: l.description, times: item.times + 1, lastCents: l.unitCents, lastSupplier: l.supplier, lastDate: l.date, purchases: [purchase, ...item.purchases] });
    const s = supplier(l.supplier);
    s.items.add(k);
    s.spentCents += Math.round(l.qty * l.unitCents);
    if (l.date > s.lastDate) s.lastDate = l.date;
  }
  // Each supplier's purchases (owner, 2026-12-14: "who, which job, cost and qty, break it down as much as possible"):
  // every photographed receipt with its items and who added it, and every card charge (the AMEX tab has no
  // card-member column, so a charge cannot say who). A card charge with the same amount as a receipt of the same
  // supplier within 3 days is that receipt paid by card: it shows once, as the receipt.
  const receiptRows = (await tx.query(
    `SELECT r.id, r.supplier, to_char(r.receipt_date, 'YYYY-MM-DD') AS date, r.total_cents::float8 AS cents, r.project_id AS "projectId",
            p.name AS "jobName", COALESCE(NULLIF(u.full_name, ''), u.email, '') AS "addedBy"
       FROM receipts r LEFT JOIN projects p ON p.id = r.project_id LEFT JOIN users u ON u.id = r.created_by`,
  )).rows;
  const linesOf = new Map();
  for (const l of (await tx.query(`SELECT receipt_id AS "receiptId", description, qty::float8 AS qty, unit_cents::float8 AS "unitCents" FROM receipt_lines ORDER BY sort_order`)).rows) {
    linesOf.set(l.receiptId, [...(linesOf.get(l.receiptId) ?? []), { name: l.description, qty: l.qty, unitCents: l.unitCents }]);
  }
  for (const r of receiptRows) {
    const s = supplier(r.supplier);
    s.receipts += 1;
    s.purchases.push({ kind: 'receipt', date: r.date, cents: r.cents, projectId: r.projectId, jobName: r.jobName ?? '', category: '', addedBy: r.addedBy, card: false, items: linesOf.get(r.id) ?? [] });
  }
  // The card ledger knows where money was spent even when no receipt was photographed.
  for (const c of (await tx.query(
    `SELECT c.description, c.amount_cents::float8 AS cents, to_char(c.charge_date, 'YYYY-MM-DD') AS date, c.category, c.project_text AS "projectText",
            c.has_receipt AS "hasReceipt", c.project_id AS "projectId", p.name AS "jobName"
       FROM card_charges c LEFT JOIN projects p ON p.id = c.project_id`,
  )).rows) {
    const s = supplier(merchantOf(c.description).replace(/\w\S*/g, (w) => w[0] + w.slice(1).toLowerCase()));
    s.cardCharges += 1;
    if (s.receipts === 0) s.spentCents += c.cents;
    if (c.date > s.lastDate) s.lastDate = c.date;
    const same = s.purchases.find((p) => p.kind === 'receipt' && !p.card && p.cents === c.cents && Math.abs(Date.parse(p.date) - Date.parse(c.date)) <= 3 * 864e5);
    if (same) { same.card = true; continue; }
    // No job of its own: the sheet's Project # cell says what it was ("Subscription", or a job Tectura does not have).
    s.purchases.push({ kind: 'card', date: c.date, cents: c.cents, projectId: c.projectId, jobName: c.jobName ?? c.projectText ?? '', category: c.category, addedBy: '', card: true, description: c.description, hasReceipt: c.hasReceipt, items: [] });
  }
  const chosen = await chosenCategories(tx);
  return {
    items: [...items.values()].sort((a, b) => a.name.localeCompare(b.name)),
    // Each supplier's category (supplier-categories.js): the one a person chose, else the automatic one.
    categories: SUPPLIER_CATEGORIES,
    suppliers: [...suppliers.values()].map(({ items: bought, ...s }) => ({
      ...s,
      category: chosen.get(s.key) ?? autoCategory(s.name, s.purchases),
      categoryChosen: chosen.has(s.key),
      items: bought.size,
      purchases: s.purchases.sort((a, b) => b.date.localeCompare(a.date)),
      // Totals by job and by category, biggest first, for the top of the opened supplier.
      byJob: totalsBy(s.purchases, (p) => p.jobName || 'No job'),
      byCategory: totalsBy(s.purchases, (p) => p.category || (p.kind === 'receipt' ? 'Receipt' : 'No category')),
    })).sort((a, b) => b.spentCents - a.spentCents),
  };
}
