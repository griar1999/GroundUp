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
// Read only: the full message text is not fetched, the index's subject and preview line are enough.

const BRANDS = [
  ['ups', /\b(tupss|the\s*ups\s*store|ups\s*store|upsstore|theupsstore|ups)\b/i],
  ['littlecaesars', /\b(little\s*caesars?|littlecaesars)\b/i],
];
const brandsIn = (text) => new Set(BRANDS.filter(([, re]) => re.test(String(text ?? ''))).map(([b]) => b));

/** A job's store number (digits, leading zeros dropped) and brand, or null when its name has no number. */
export function jobKey(job) {
  const own = String(job.jobNumber ?? '').match(/\d{3,6}/)?.[0];
  const fromName = [...String(job.name ?? '').matchAll(/\d{3,6}/g)].at(-1)?.[0];
  const digits = own ?? fromName;
  if (!digits) return null;
  const brand = [...brandsIn(job.name)][0] ?? null;
  return { number: String(Number(digits)), brand };
}

/** The store numbers standing on their own in some words (not part of a date, a time, an amount or a longer code). */
export function numbersIn(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/(?<![\d$./:-])#?\s?(\d{3,6})(?![\d/:]|\.\d|-\d)/g)) out.push(String(Number(m[1])));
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
      let found = keyed.filter((x) => x.key.number === number);
      if (found.length > 1) found = found.filter((x) => !x.key.brand || brands.has(x.key.brand));
      if (found.length > 1) found = found.filter((x) => x.key.brand && brands.has(x.key.brand));
      if (found.length === 1) named.set(found[0].job.id, found[0].job);
    }
    if (named.size === 1) return [...named.values()][0];
    if (named.size > 1) return null;
  }
  return null;
}
