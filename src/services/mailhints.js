// src/services/mailhints.js
// What a conversation in the Mail list is about, read from its subject and preview line (owner, 2026-12-16: the
// mail redesign, "show mockups before coding", approved with the date tile and the job and invoice chips). Used by
// listMailbox (src/services/mailbox.js) for every row it returns; shown by mailScreen in public/app.js.
// Nothing is stored and no message is read: the words are the subject and Gmail's preview line already in the index.
//
//   kind     the avatar's small badge: security (sign-in and password alerts), money (invoices and payments),
//            delivery (orders and shipping), meeting (invitations, calls, walkthroughs, inspections), or null.
//   date     the date tile: a delivery or meeting date found in the words (YYYY-MM-DD), with its word.
//   invoice  a Tectura invoice the words name ("Invoice 12056"), when it is one of the company's: its id, number and
//            whether its client link still works; its due date becomes the tile while it does.
//
// Dates: "Tue, Jan 14", "January 14, 2027", "Dec 22", "12/22", "12/22/2026", or a weekday ("Thursday"). A date with no
// year is taken in the year that puts it nearest after the email (within a week before it), so a December email about
// "Jan 14" means next January. Only a date the words tie to a delivery or a meeting is shown.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const KINDS = [
  ['security', /\b(security alert|new sign-?in|signed in|new device|password|verification code|verify your|2-step|suspicious|unusual activity)\b/i],
  ['money', /\b(invoices?|payments?|paid|remittance|receipt for|ach|wire transfer|balance due|statement)\b/i],
  ['delivery', /\b(deliver(?:y|ed|ing)?|shipped|shipping|shipment|out for delivery|arriv(?:e|es|ing|al)|expected by|tracking|order (?:confirmation|#|number|\d)|your order|pick-?up)\b/i],
  ['meeting', /\b(invitation:|meeting|call\b|walk-?through|inspection|appointment|site visit|zoom|teams meeting|calendar)\b/i],
];
const WORD = { delivery: 'Delivery', meeting: 'Meeting' };

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const real = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };

/** The year that puts month/day nearest after `sent` (allowing a week before it). */
function yearFor(m, d, sent) {
  const y = sent.getUTCFullYear();
  const floor = sent.getTime() - 7 * 86_400_000;
  return Date.UTC(y, m - 1, d) >= floor ? y : y + 1;
}

/** The first date the words give, as YYYY-MM-DD, or null. `sent`: when the email came (a Date). */
export function findDate(words, sent) {
  const text = String(words ?? '');
  const named = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/i);
  if (named) {
    const m = MONTHS.indexOf(named[1].slice(0, 3).toLowerCase()) + 1;
    const d = Number(named[2]);
    const y = named[3] ? Number(named[3]) : yearFor(m, d, sent);
    if (real(y, m, d)) return iso(y, m, d);
  }
  const slash = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b/);
  if (slash) {
    const m = Number(slash[1]); const d = Number(slash[2]);
    const y = slash[3] ? (slash[3].length === 2 ? 2000 + Number(slash[3]) : Number(slash[3])) : yearFor(m, d, sent);
    if (m >= 1 && m <= 12 && real(y, m, d)) return iso(y, m, d);
  }
  const weekday = text.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);
  if (weekday) {
    const want = DAYS.indexOf(weekday[1].toLowerCase());
    const t = new Date(Date.UTC(sent.getUTCFullYear(), sent.getUTCMonth(), sent.getUTCDate()));
    const ahead = (want - t.getUTCDay() + 7) % 7 || 7;
    t.setUTCDate(t.getUTCDate() + ahead);
    return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  return null;
}

/** The invoice numbers the words name ("Invoice 12056", "invoice #1001"). */
export function invoiceNumbers(words) {
  return [...String(words ?? '').matchAll(/\binvoice\s*(?:no\.?|number|#)?\s*(\d{3,8})\b/gi)].map((m) => Number(m[1]));
}

/**
 * The hints for one row. invoices: the company's invoices those words name, by number ({ id, number, dueOn, linkLive }).
 * @returns {{ kind: string|null, date: { day: string, word: string }|null, invoice: object|null }}
 */
export function hintsFor(row, invoices = new Map()) {
  const words = `${row.subject ?? ''} ${row.snippet ?? ''}`;
  const sent = new Date(row.at ?? Date.now());
  const invoice = invoiceNumbers(words).map((n) => invoices.get(n)).find(Boolean) ?? null;
  const kind = invoice ? 'money' : (KINDS.find(([, re]) => re.test(words))?.[0] ?? null);
  let date = null;
  if (invoice?.linkLive && invoice.dueOn) date = { day: invoice.dueOn, word: 'Due' };
  else if (WORD[kind]) {
    const day = findDate(words, sent);
    if (day) date = { day, word: WORD[kind] };
  }
  return { kind, date, invoice: invoice && { id: invoice.id, number: invoice.number, linkLive: invoice.linkLive } };
}
