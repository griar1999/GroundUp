// public/statement-pdf.js
// Reads a bank or card statement PDF into lines, entirely in the browser: the file never leaves the person's
// device and nothing is sent to any outside service (the owner's choice, 2026-12-07). Serves the Reconcile
// screen's upload (readStatement in public/app.js), which posts the result to POST /api/reconcile/statements.
// Loaded only when a PDF is chosen, because the PDF library (public/vendor/pdf.min.mjs, Mozilla's pdf.js,
// Apache-2.0) is large.
//
// What it finds, from the text printed in the PDF (a scanned picture of a statement has no text and is refused):
//   * the statement period, so the statement lands in the month most of it covers and dates printed without a
//     year get the right one (a December line on a statement closing in January belongs to the year before);
//   * the opening and closing balance;
//   * each transaction: date, description, amount and, for a check, its number.
// Money out is negative and money in is positive, as in the rest of Reconcile. Which way an amount goes is
// decided, in this order, by: a sign printed on it (-, parentheses, CR); the column it sits under
// (Withdrawals / Deposits); a running balance beside it; the section it is listed in ("Deposits and other
// credits"); and last, for a card, that an unsigned amount is a charge. Amounts are whole US cents.
// The server refuses a statement whose lines do not add up to its closing balance, so a misread is caught
// there and not saved.

// Amounts under a dollar may be printed with no leading zero (".63": a bank's account-verification deposits).
const MONEY = /^[-+]?\(?\$?\s?(\d{1,3}(,\d{3})+|\d+)?\.\d{2}\)?(-|\s?CR|\s?DR)?$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n) => String(n).padStart(2, '0');

/** "$1,234.56-" -> { cents: 123456, sign: -1 } ; sign is 0 when the amount itself does not say. */
function money(text) {
  const raw = text.replace(/\s/g, '');
  const cents = Math.round(Number(raw.replace(/[^0-9.]/g, '')) * 100);
  const sign = /^-|-$|^\(.*\)$|DR$/i.test(raw) ? -1 : /CR$|^\+/i.test(raw) ? 1 : 0;
  return { cents, sign };
}

/** A date at the very start of some text. @returns {{ month, day, year|null, length }|null} */
function dateAt(text) {
  let m = text.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}|\d{2}))?(?=\s|$)/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12 && Number(m[2]) >= 1 && Number(m[2]) <= 31) return { month: Number(m[1]), day: Number(m[2]), year: m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : null, length: m[0].length };
  m = text.match(/^([A-Za-z]{3,9})\.?\s(\d{1,2})(?:,?\s(\d{4}))?(?=\s|$|,)/);
  const month = m ? MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1 : 0;
  if (m && month > 0 && Number(m[2]) >= 1 && Number(m[2]) <= 31) return { month, day: Number(m[2]), year: m[3] ? Number(m[3]) : null, length: m[0].length };
  return null;
}

/** Every full date (with its year) written anywhere in a line, in the order printed. */
function fullDates(text) {
  const out = [];
  const re = /(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})\b|\b([A-Za-z]{3,9})\.?\s(\d{1,2}),?\s(\d{4})\b/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const d = dateAt(m[0]);
    if (d?.year) out.push(`${d.year}-${pad(d.month)}-${pad(d.day)}`);
  }
  return out;
}

const SECTION_SKIP = /daily (ledger |ending |account )?balances?|balance summary|daily balance|interest (rate|summary)|rewards? summary|account summary|summary of account/i;
const SECTION_IN = /deposits?|credits?|additions?|payments? (and|&) (other )?credits?|money in/i;
const SECTION_OUT = /withdrawals?|debits?|subtractions?|checks?( paid)?|purchases?|fees?|charges?|money out|cash advances?|interest charged/i;
const NOT_A_LINE = /(beginning|ending|opening|closing|previous|prior|starting|new) balance|balance forward|^total\b/i;

/**
 * The lines of a statement from its positioned text.
 * @param pages  one entry per page: its text lines top to bottom, each a list of { text, x, right } left to right
 * @param kind   'bank' or 'card'
 * @param today  only for tests: the day "this year" is judged from
 * @returns {{ rows: { date, description, amountCents, checkNumber }[], openingCents, closingCents, periodEnd, month }}
 */
export function statementFromText(pages, kind = 'bank', today = new Date()) {
  const lines = pages.flat().map((tokens) => ({ tokens, text: tokens.map((t) => t.text).join(' ').replace(/\s+/g, ' ').trim() })).filter((l) => l.text);

  // The period: "November 1, 2026 through November 30, 2026", "11/01/26 - 11/30/26", or a closing/statement date alone.
  let periodEnd = null;
  let periodStart = null;
  for (const l of lines.slice(0, 80)) {
    const dates = fullDates(l.text);
    if (dates.length >= 2 && /through|thru|\bto\b|-|–|period/i.test(l.text)) { periodStart = dates[dates.length - 2]; periodEnd = dates[dates.length - 1]; break; }
    if (dates.length >= 1 && /(statement|closing|ending) date|statement (period )?end|period ending|as of/i.test(l.text) && !periodEnd) periodEnd = dates[dates.length - 1];
  }
  const anyDate = periodEnd ?? lines.map((l) => fullDates(l.text)[0]).find(Boolean) ?? null;
  const endYear = Number((anyDate ?? today.toISOString()).slice(0, 4));
  const endMonth = Number((anyDate ?? today.toISOString()).slice(5, 7));
  // A date printed without its year belongs to the statement's year, or the year before when its month is later than the closing month.
  const iso = (d) => `${d.year ?? (d.month > endMonth ? endYear - 1 : endYear)}-${pad(d.month)}-${pad(d.day)}`;

  // Balances: the last amount on the first line that names each.
  const balanceOn = (pattern) => {
    for (const l of lines) {
      if (!pattern.test(l.text)) continue;
      const amounts = l.tokens.filter((t) => MONEY.test(t.text.trim()));
      if (amounts.length === 0) continue;
      const { cents, sign } = money(amounts[amounts.length - 1].text);
      return sign < 0 ? -cents : cents;
    }
    return null;
  };
  const openingCents = balanceOn(/(beginning|opening|previous|prior|starting) balance|balance forward/i);
  const closingCents = balanceOn(/(ending|closing|new) balance/i);

  const rows = [];
  let section = 0; // +1 money in, -1 money out, 0 unknown, null = a part of the statement that lists no transactions
  let columns = null; // right edges of the heading words: { out, in, balance }
  let runningCents = openingCents;
  let last = null; // the row a following description-only line would continue
  for (const l of lines) {
    const amounts = l.tokens.filter((t) => MONEY.test(t.text.trim()));
    const first = dateAt(l.text);

    // Checks are often printed several to a line ("1041 11/03 250.00   1042 11/05 80.00"): one row per amount.
    // Such a line may begin with the check's number, not its date.
    const dated = l.tokens.filter((t) => dateAt(t.text.trim()));
    if (section === -1 && dated.length >= 1 && amounts.length === dated.length && (dated.length > 1 || !first)) {
      let from = 0;
      for (const amount of amounts) {
        const upTo = l.tokens.indexOf(amount);
        const part = l.tokens.slice(from, upTo);
        const d = part.map((t) => dateAt(t.text.trim())).find(Boolean);
        const number = part.map((t) => t.text.trim().replace(/[*^]/g, '')).find((t) => /^\d{3,8}$/.test(t));
        if (d) rows.push({ date: iso(d), description: number ? `Check ${number}` : 'Check', amountCents: -money(amount.text).cents, checkNumber: number ?? '' });
        from = upTo + 1;
      }
      last = null;
      continue;
    }

    if (!first) {
      // A heading row names the columns; a section title says which way the lines under it go.
      const heads = { out: null, in: null, balance: null };
      for (const t of l.tokens) {
        if (/withdrawal|debit|subtraction|money out|charges?$/i.test(t.text)) heads.out = t.right;
        else if (/deposit|credit|addition|money in/i.test(t.text)) heads.in = t.right;
        else if (/balance/i.test(t.text)) heads.balance = t.right;
      }
      const named = Object.values(heads).filter((v) => v !== null).length;
      if (named >= 2 && amounts.length === 0 && /date|description|amount|balance/i.test(l.text)) { columns = heads; last = null; continue; }
      if (amounts.length === 0 && l.text.length < 70) {
        if (SECTION_SKIP.test(l.text)) { section = null; last = null; continue; }
        if (SECTION_IN.test(l.text) && !SECTION_OUT.test(l.text.replace(SECTION_IN, ''))) { section = 1; last = null; continue; }
        if (SECTION_OUT.test(l.text)) { section = -1; last = null; continue; }
      }
      // A second line of description under a transaction.
      if (last && amounts.length === 0 && l.text.length < 120 && !/page \d|continued|account (number|#)|statement|^total\b|balance/i.test(l.text) && l.tokens[0].x >= last.x - 6) {
        last.row.description = `${last.row.description} ${l.text}`.slice(0, 300);
      } else last = null;
      continue;
    }
    if (section === null || amounts.length === 0) { last = null; continue; }
    if (NOT_A_LINE.test(l.text)) { last = null; continue; }

    // One transaction: its amount is the one not under Balance; a second date after the first (posting date) is skipped.
    let rest = l.text.slice(first.length).trim();
    const second = dateAt(rest);
    if (second) rest = rest.slice(second.length).trim();
    const nearest = (t) => {
      if (!columns) return null;
      const options = Object.entries(columns).filter(([, right]) => right !== null).map(([name, right]) => [name, Math.abs(right - t.right)]).sort((a, b) => a[1] - b[1]);
      return options[0] && options[0][1] < 45 ? options[0][0] : null;
    };
    let balance = null;
    let chosen = amounts.filter((t) => nearest(t) !== 'balance');
    if (chosen.length !== amounts.length) balance = amounts.find((t) => nearest(t) === 'balance');
    else if (amounts.length >= 2) { balance = amounts[amounts.length - 1]; chosen = amounts.slice(0, -1); }
    const amount = chosen[0];
    if (!amount) { last = null; continue; }
    const { cents, sign: printed } = money(amount.text);
    if (cents === 0) { last = null; continue; }
    const balanceCents = balance ? money(balance.text).cents * (money(balance.text).sign < 0 ? -1 : 1) : null;
    let sign = printed;
    const under = nearest(amount);
    if (sign === 0 && under === 'out') sign = -1;
    if (sign === 0 && under === 'in') sign = 1;
    if (sign === 0 && balanceCents !== null && runningCents !== null) {
      if (runningCents + cents === balanceCents) sign = 1;
      else if (runningCents - cents === balanceCents) sign = -1;
    }
    if (sign === 0) sign = section;
    // A card statement prints a charge as a plain amount and a payment or refund with a minus or CR: the opposite
    // of money in and out, so a printed sign is turned round for a card and an unsigned amount is a charge.
    if (kind === 'card') sign = printed !== 0 ? (printed < 0 ? 1 : -1) : sign !== 0 && under ? sign : section === 1 ? 1 : -1;
    if (sign === 0) sign = -1;
    if (balanceCents !== null) runningCents = balanceCents;
    else if (runningCents !== null) runningCents += sign * cents;

    const cut = rest.indexOf(amount.text.trim());
    const description = (cut > 0 ? rest.slice(0, cut) : rest).replace(/\s+/g, ' ').trim().slice(0, 300);
    const check = description.match(/\bche?c?k\s*(?:no\.?|number|#)?\s*(\d{3,8})\b/i) ?? (section === -1 && /^\d{3,8}$/.test(description) ? [null, description] : null);
    const row = { date: iso(first), description: description || (check ? `Check ${check[1]}` : ''), amountCents: sign * cents, checkNumber: check ? check[1] : '' };
    rows.push(row);
    const where = l.tokens.find((t) => !dateAt(t.text.trim()) && !MONEY.test(t.text.trim()));
    last = where ? { row, x: where.x } : null;
  }

  // The month a statement belongs to is the one it closes in (a card closing Jan 15 is January's), except a period
  // that runs over by a day or three: a bank whose statements run Jul 1 - Aug 2 files that one under July, not
  // August (owner, 2026-12-11; the July statement had landed on August and the real August one then had nowhere to
  // go). Without a printed period, the month most lines fall in.
  const counts = {};
  for (const r of rows) counts[r.date.slice(0, 7)] = (counts[r.date.slice(0, 7)] ?? 0) + 1;
  const spillsOver = periodStart && periodEnd && periodStart.slice(0, 7) < periodEnd.slice(0, 7) && Number(periodEnd.slice(8, 10)) <= 3 && Number(periodStart.slice(8, 10)) <= 5;
  const month = spillsOver ? periodStart.slice(0, 7) : periodEnd ? periodEnd.slice(0, 7) : Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] ?? null;
  return { rows, openingCents, closingCents, periodEnd, month };
}

/**
 * Some banks print a bold heading by printing it several times on the same spot, which reads as the same words
 * run together ("OTHER DEBITSOTHER DEBITSOTHER DEBITS"). One copy is kept.
 */
export function unbold(text) {
  for (let copies = 6; copies >= 2; copies -= 1) {
    if (text.length % copies !== 0) continue;
    const one = text.slice(0, text.length / copies);
    if (one.trim().length >= 3 && one.repeat(copies) === text) return one;
  }
  return text;
}

/** The positioned text of each page: words on the same height make a line, left to right. */
async function pagesOf(file) {
  const pdfjs = await import('/vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
  // isEvalSupported off: the app's security policy allows no generated code, and reading text needs none.
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false, disableFontFace: true }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const items = (await page.getTextContent()).items.filter((i) => i.str && i.str.trim());
    const byLine = [];
    for (const i of items) {
      const y = i.transform[5];
      const x = i.transform[4];
      let line = byLine.find((l) => Math.abs(l.y - y) < 3);
      if (!line) byLine.push(line = { y, parts: [] });
      line.parts.push({ text: i.str, x, right: x + i.width });
    }
    byLine.sort((a, b) => b.y - a.y);
    pages.push(byLine.map((l) => {
      // Pieces that touch are one word or figure ("$" and "1,234.56", or a description set in several runs); a gap starts a new one.
      const sorted = l.parts.sort((a, b) => a.x - b.x);
      const tokens = [];
      for (const p of sorted) {
        const prev = tokens[tokens.length - 1];
        if (prev && p.x - prev.right < 4) { prev.text += (p.x - prev.right > 1 ? ' ' : '') + p.text; prev.right = p.right; } else tokens.push({ ...p });
      }
      for (const t of tokens) t.text = unbold(t.text);
      // A description is several words with small gaps: split a run again where an amount or a date stands alone inside it.
      return tokens.flatMap((t) => {
        const words = t.text.split(/\s+/).filter(Boolean);
        if (words.length < 2 || !words.some((w) => MONEY.test(w))) return [t];
        const width = (t.right - t.x) / Math.max(1, t.text.length);
        let at = t.x;
        const out = [];
        let run = null;
        for (const w of words) {
          const piece = { text: w, x: at, right: at + w.length * width };
          at = piece.right + width;
          if (MONEY.test(w)) { run = null; out.push(piece); } else if (run) { run.text += ` ${w}`; run.right = piece.right; } else out.push(run = piece);
        }
        return out;
      });
    }));
  }
  return pages;
}

// Words that say how a statement is laid out and nothing about whose it is. Everything else is blanked in layoutOf.
const LAYOUT_WORDS = new Set(('date dates description descriptions amount amounts balance balances previous ending beginning opening closing new prior starting forward '
  + 'deposit deposits credit credits check checks debit debits withdrawal withdrawals other daily total totals statement period through thru page number no ref reference '
  + 'service charge charges interest summary account additions subtractions payment payments purchase purchases fee fees electronic atm card and of to on in for the this your '
  + 'paid item items transaction transactions activity detail details continued ledger average minimum from as cr dr money out posted posting trans effective '
  + 'january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec').split(' '));

/**
 * The shape of a statement with everything private taken out, for working out why one could not be read: each
 * line's words with where they start, every digit shown as 9 and every word that is not a layout word (a name, a
 * payee, an address) shown as x's. No account number, name, date or amount survives.
 */
export function layoutOf(pages) {
  const blank = (text) => text.replace(/[A-Za-z]+/g, (w) => (LAYOUT_WORDS.has(w.toLowerCase()) ? w : 'x'.repeat(Math.min(w.length, 12)))).replace(/\d/g, '9');
  return pages.map((page, n) => [`--- page ${n + 1} ---`, ...page.slice(0, 160).map((tokens) => tokens.map((t) => `[${Math.round(t.x)}-${Math.round(t.right)}]${blank(t.text)}`).join('  '))].join('\n')).join('\n').slice(0, 60000);
}

/** Reads a statement PDF. Throws a plain-words error when it has no text or no transactions were found. */
export async function readPdfStatement(file, kind) {
  const pages = await pagesOf(file);
  if (pages.every((p) => p.length === 0)) throw new Error('This PDF is a scanned picture with no text in it. Download the statement from the bank’s website instead.');
  const found = statementFromText(pages, kind);
  // The layout travels with the result (and with the error) so a statement that will not add up can be looked into.
  if (found.rows.length === 0) throw Object.assign(new Error('No transactions were found in that PDF.'), { layout: layoutOf(pages) });
  return { ...found, layout: layoutOf(pages) };
}
