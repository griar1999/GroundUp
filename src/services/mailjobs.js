// src/services/mailjobs.js
// Which job a conversation is about, from its subject and preview line (owner, 2026-12-16: "read the email subject
// and body of the email to determine the JOB info, then add that job label"). Used by src/services/mailbox.js when a
// conversation is indexed, and to go back over conversations already in the list that no person has filed. A person's
// own choice (filing under a job, or taking it off) is never changed.
//
// How it decides, first match wins:
//   1. The job's whole name in the subject ("UPS 6626 floor schedule").
//   2. The job's store number in the subject, standing on its own ("The UPS Store 4418", "TUPSS 0250", "#1450",
//      "4417 Westchester"). The number is the job number when the job has one, else the last run of 3 to 6 digits in
//      its name ("UPS 4418" -> 4418, "Little Caesars - 0005" -> 0005). Leading zeros do not matter (0250 = 250).
//   3. The same in the preview line (the start of the message), for mail whose subject names no store.
// When two jobs share the number (a UPS Store 0250 and a Little Caesars 0250), the brand decides: words in the
// subject, preview or the senders' addresses (UPS, TUPSS, The UPS Store, upsstore.com, Little Caesars). Still more
// than one: no job (a wrong label is worse than none). So too when the words name two or more different jobs.
// jobFor works from the index alone (subject and preview line). jobInText (owner, 2026-12-16: "Read the full email
// body to find the job too") applies the same rules to a conversation's full text, minus quoted earlier mail, for the
// conversations jobFor could not place; src/services/mailbox.js reads that text from Gmail a few at a time.
// mailFiles picks which files of a conversation filed under a job are saved into the job's Files (owner,
// 2026-12-16: "if invoices or images or files are attached placed them in under the FILE and dropbox folder").

const BRANDS = [
  ['ups', /\b(tupss|the\s*ups\s*store|ups\s*store|upsstore|theupsstore|ups)\b/i],
  ['littlecaesars', /\b(little\s*caesars?|littlecaesars)\b/i],
];
const brandsIn = (text) => new Set(BRANDS.filter(([, re]) => re.test(String(text ?? ''))).map(([b]) => b));
// A job of one brand is never matched by number when the words name only other brands: a UPS Store e-mail that
// happens to carry "0002" is not about Little Caesars - 0002. Words naming no brand at all still match.
const brandFits = (key, brands) => !key.brand || brands.size === 0 || brands.has(key.brand);

/** A job's store number (digits, leading zeros dropped) and brand, or null when its name has no number. */
export function jobKey(job) {
  const own = String(job.jobNumber ?? '').match(/\d{3,6}/)?.[0];
  const fromName = [...String(job.name ?? '').matchAll(/\d{3,6}/g)].at(-1)?.[0];
  const digits = own ?? fromName;
  if (!digits) return null;
  const brand = [...brandsIn(job.name)][0] ?? null;
  return { number: String(Number(digits)), brand };
}

/**
 * The store numbers standing on their own in some words (not part of a date, a time, an amount or a longer code).
 * Digits right after a letter are part of a code, not a store number: "CWFUP0002" in a landlord's reference once
 * filed a UPS Store 8466 estimate request under Little Caesars - 0002 (2026-12-17).
 */
export function numbersIn(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/(?<![\dA-Za-z$./:-])#?\s?(\d{3,6})(?![\d/:]|\.\d|-\d)/g)) out.push(String(Number(m[1])));
  return out;
}

/**
 * The job a conversation is about, or null. jobs: [{ id, name, jobNumber }] (the company's open jobs).
 * row: { subject, snippet, addresses }.
 */
export function jobFor(jobs, row) {
  const subject = String(row.subject ?? '');
  const snippet = String(row.snippet ?? '');
  const lower = subject.toLowerCase();
  // 1. The whole name; the longest first, so "UPS 66260" is not taken for "UPS 6626".
  const named = [...jobs].sort((a, b) => b.name.length - a.name.length).find((j) => j.name.length >= 3 && lower.includes(j.name.toLowerCase()));
  if (named) return named;
  const keyed = jobs.map((j) => ({ job: j, key: jobKey(j) })).filter((x) => x.key);
  const brands = brandsIn(`${subject} ${snippet} ${(row.addresses ?? []).join(' ')}`);
  // 2 and 3. A store number in the subject, then in the preview line. Words that name two or more different jobs
  // (a list of past stores given as references) are about none of them in particular, so they file nothing.
  for (const words of [subject, snippet]) {
    const named = new Map();
    for (const number of numbersIn(words)) {
      let found = keyed.filter((x) => x.key.number === number && brandFits(x.key, brands));
      if (found.length > 1) found = found.filter((x) => !x.key.brand || brands.has(x.key.brand));
      if (found.length > 1) found = found.filter((x) => x.key.brand && brands.has(x.key.brand));
      if (found.length === 1) named.set(found[0].job.id, found[0].job);
    }
    if (named.size === 1) return [...named.values()][0];
    if (named.size > 1) return null;
  }
  return null;
}

/**
 * The part of a message its sender wrote: quoted earlier mail is cut, so a reply that quotes a thread about another
 * store does not count that store. Cuts at "On ... wrote:", "-----Original Message-----", an Outlook "From: ... Sent:"
 * block, and drops lines starting with ">".
 */
export function ownText(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const [i, line] of lines.entries()) {
    const t = line.trim();
    if (/^-{2,}\s*original message\s*-{2,}$/i.test(t) || /^_{10,}$/.test(t)) break;
    if (/^on\b.{0,200}\bwrote:$/i.test(t) || (/^on\b/i.test(t) && /wrote:$/i.test(`${t} ${String(lines[i + 1] ?? '').trim()}`) && t.length < 200)) break;
    if (/^from:\s/i.test(t) && lines.slice(i + 1, i + 4).some((l) => /^(sent|date):\s/i.test(l.trim()))) break;
    if (t.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').slice(0, 20000);
}

/**
 * The job some full text is about, by the same rules as jobFor: a job's whole name, else its store number standing on
 * its own (brand from the text and the addresses on a tie). Two or more different jobs named: none.
 */
export function jobInText(jobs, text, addresses = []) {
  const words = String(text ?? '');
  const lower = words.toLowerCase();
  // Whole names; a name inside a longer one that also matched ("UPS 662" in "UPS 6626") does not count apart.
  const names = [...jobs].filter((j) => j.name.length >= 3 && lower.includes(j.name.toLowerCase()));
  const whole = names.filter((j) => !names.some((o) => o !== j && o.name.length > j.name.length && o.name.toLowerCase().includes(j.name.toLowerCase())));
  if (whole.length === 1) return whole[0];
  if (whole.length > 1) return null;
  const keyed = jobs.map((j) => ({ job: j, key: jobKey(j) })).filter((x) => x.key);
  const brands = brandsIn(`${words} ${addresses.join(' ')}`);
  const named = new Map();
  for (const number of new Set(numbersIn(words))) {
    let found = keyed.filter((x) => x.key.number === number && brandFits(x.key, brands));
    if (found.length > 1) found = found.filter((x) => !x.key.brand || brands.has(x.key.brand));
    if (found.length > 1) found = found.filter((x) => x.key.brand && brands.has(x.key.brand));
    if (found.length === 1) named.set(found[0].job.id, found[0].job);
  }
  return named.size === 1 ? [...named.values()][0] : null;
}

// What a job file may be (src/services/files.js checks the bytes again), by Gmail's type or the file name.
const SAVEABLE = /^(application\/pdf|image\/(jpeg|jpg|png)|application\/vnd\.openxmlformats-officedocument\.(spreadsheetml\.sheet|wordprocessingml\.document)|application\/(vnd\.ms-excel|msword)|text\/csv)$/;
const SAVEABLE_NAME = /\.(pdf|jpe?g|png|xlsx?|docx?|csv)$/i;
// Pictures smaller than this are logos and signature icons, not photos of the work.
export const MIN_PHOTO_BYTES = 20 * 1024;
const MAX_BYTES = 25 * 1024 * 1024;
// Pictures named like Outlook's inline images (image001.png) smaller than this are signature logos.
export const SIGNATURE_BYTES = 150 * 1024;

/**
 * The files of a conversation worth saving to its job: [{ message, file, ref, kind }]. Only mail that came in (not
 * the person's own sent mail or drafts, which are mostly files already in Tectura); not pictures shown inside the
 * message (signatures, logos) or small ones; only what a job file may be, 25 MB at most. kind: 'invoice' (a PDF named
 * like an invoice, or a PDF in a conversation whose subject says invoice), 'photo' or 'other', for its label.
 * ref: the message's Message-ID header (the same in every mailbox it reached) and the file's place in it.
 */
export function mailFiles(messages, subject = '') {
  const out = [];
  for (const m of messages ?? []) {
    if (m.sent || m.draft) continue;
    for (const f of m.files ?? []) {
      const name = String(f.name ?? '');
      if (!SAVEABLE.test(f.mime) && !SAVEABLE_NAME.test(name)) continue;
      if (f.size > MAX_BYTES) continue;
      const photo = /^image\//.test(f.mime) || /\.(jpe?g|png)$/i.test(name);
      if (photo && (f.size < MIN_PHOTO_BYTES || (f.cid && String(m.html ?? '').includes(`cid:${f.cid}`)))) continue;
      // Outlook names the pictures in a signature image001.png, image002.png… and does not always mark them as shown
      // inside the message; small ones are logos, not site photos (seen 2026-12-17: image003-005.png, 35-102 KB).
      if (photo && /^image\d*\.(png|jpe?g|gif)$/i.test(name) && f.size < SIGNATURE_BYTES) continue;
      const pdf = f.mime === 'application/pdf' || /\.pdf$/i.test(name);
      const invoice = pdf && (/invoice|\binv\b|\binv[-_#\s]?\d/i.test(name) || /\binvoice/i.test(subject));
      const ref = `${String(m.messageId || m.id).replace(/[<>\s]/g, '').slice(0, 500)}#${f.index}`;
      out.push({ message: m, file: f, ref, kind: invoice ? 'invoice' : photo ? 'photo' : 'other' });
    }
  }
  return out;
}
