// src/services/email.js
// Sends Metivo's own emails through Resend (https://resend.com): team
// invitations, signing links for contracts and change orders, the "it has
// been signed" note back to the sender, invoices and milestone reminders. Called from the routes in
// src/app.js after the database work has been saved. Reads/writes no tables.
//
// Configuration, set on the Worker (src/worker.js):
//   RESEND_API_KEY  secret  the Resend API key
//   EMAIL_FROM      var     optional sender, e.g. "Tectura <noreply@tecturainc.com>"
//
// Rules:
//   * Email is a convenience, never the record. A message that fails to send
//     must not undo an invitation or a document, so send() never throws; it
//     answers true or false and the screens still show the link to share.
//   * Without an API key nothing is sent and send() answers false. This is the
//     normal state in tests and local development.
//   * Everything a person typed (names, titles) is escaped before it goes
//     into the HTML part, and line breaks are stripped from subjects, so no
//     one can inject markup or extra headers into a message.
//   * Messages sent on a company's behalf show that company as the sender's
//     name ("Elite Construction via Metivo") while the address stays
//     Metivo's, the only one verified for sending. Sending from a company's
//     own address needs that company's domain verified with Resend first;
//     that is planned for when outside companies join, not built yet.
//   * The links in these emails are the same one-time or secret links the app
//     shows; they are sent only to the address the sender chose.

// Only used by the Resend fallback, which is not set up on the live site (no RESEND_API_KEY): the company's own
// Google Workspace mailbox sends Tectura's e-mails (src/services/companymail.js). If Resend is added later,
// tecturainc.com must first be verified there as a sending domain.
const DEFAULT_FROM = 'Tectura <noreply@tecturainc.com>';

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const oneLine = (value) => String(value).replace(/[\r\n]+/g, ' ').trim();

/**
 * @param apiKey Resend API key; without it the mailer is switched off.
 * @param from sender shown on the email
 * @param fetchImpl replaced in tests
 */
export function createMailer({ apiKey, from, fetchImpl = fetch } = {}) {
  const configured = Boolean(apiKey);
  return {
    configured,
    /** Sends one message. @returns {Promise<boolean>} whether Resend accepted it */
    async send({ to, subject, text, html, replyTo, fromName }) {
      if (!configured || !to) return false;
      const sender = from || DEFAULT_FROM;
      // Only the display name changes; quotes, brackets and line breaks are
      // dropped from it so a company name cannot alter the address or headers.
      const address = sender.match(/<([^<>]+)>/)?.[1] ?? sender;
      const shownAs = fromName ? oneLine(fromName).replace(/["<>\\,;:@]/g, '').slice(0, 80) : '';
      try {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: shownAs ? `${shownAs} via Tectura <${address}>` : sender, to: [to], subject: oneLine(subject).slice(0, 200), text, html, reply_to: replyTo || undefined }),
        });
        // The status is logged, never the message: it contains a private link.
        if (!res.ok) console.error(`Email not sent: Resend answered ${res.status}`);
        return res.ok;
      } catch (err) {
        console.error(`Email not sent: ${err?.name ?? 'error'}`);
        return false;
      }
    },
  };
}

/** A plain message: a few paragraphs and, when there is a link, one button-like link. */
function message(subject, paragraphs, link, linkWords, footer) {
  const text = [...paragraphs, link && `${linkWords}: ${link}`, footer].filter(Boolean).join('\n\n');
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#0A1230;max-width:520px">',
    ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
    !link ? '' : `<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#f47722;color:#ffffff;font-weight:700;text-decoration:none;padding:12px 18px;border-radius:8px">${escapeHtml(linkWords)}</a></p>`,
    footer ? `<p style="color:#5A6368;font-size:14px">${escapeHtml(footer)}</p>` : '',
    '</div>',
  ].join('');
  return { subject, text, html };
}

/** "You have been invited to join <company>". The link works once, for this address. */
export function invitationEmail({ to, companyName, inviterName, link, days }) {
  return {
    to,
    fromName: companyName,
    ...message(
      `Join ${oneLine(companyName)} on Tectura`,
      [`${oneLine(inviterName) || 'Your company'} invited you to join ${oneLine(companyName)} on Tectura.`],
      link,
      'Accept the invitation',
      `This link works once, only for ${to}, for ${days} days. If you were not expecting it, you can ignore this email.`,
    ),
  };
}

/** The signing link for a contract or change order, sent to the client. */
export function signingEmail({ to, companyName, title, recipientName, link, days, replyTo, wording }) {
  const hello = oneLine(recipientName) ? `Hello ${oneLine(recipientName)},` : 'Hello,';
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      // wording: the company's own subject and paragraphs, already filled in
      // (src/services/templates.js). The link and the privacy line below are
      // always added here, whatever the template says.
      wording?.subject || `${oneLine(companyName)} sent you “${oneLine(title)}” to sign`,
      wording?.paragraphs?.length ? wording.paragraphs : [hello, `${oneLine(companyName)} sent you “${oneLine(title)}” to review and sign.`],
      link,
      'Review and sign',
      `This private link is for you and works for ${days} days. Please do not forward it.`,
    ),
  };
}

/** Tells the person who sent a document that the client has signed it. */
export function signedEmail({ to, title, jobName, signedName, link }) {
  return {
    to,
    ...message(`Signed: ${oneLine(title)}`, [`${oneLine(signedName)} signed “${oneLine(title)}” for ${oneLine(jobName)}.`], link, 'Open the job', ''),
  };
}

/** To the company's owners and office people: a client opened an invoice link that had run out (invoices.expiredLink). */
export function expiredInvoiceEmail({ to, number, jobName, clientName, link }) {
  return {
    to,
    ...message(
      `Send a new invoice: ${oneLine(jobName)} (Invoice ${number})`,
      [`${clientName ? oneLine(clientName) : 'Your client'} opened the link to invoice ${number} for ${oneLine(jobName)}, but the link had expired.`, 'Send the invoice again from the job so they get a new link.'],
      link,
      'Open the job',
      '',
    ),
  };
}

/** Invites a subcontractor to bid on a trade, with the private link to their bid page (src/services/bids.js). */
export function bidInviteEmail({ to, replyTo, companyName, subName, trade, jobName, due, link, days, reminder = false }) {
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      `${reminder ? 'Reminder: bid due soon' : 'Bid request'}: ${oneLine(trade)} · ${oneLine(jobName)}`,
      [`Hello ${oneLine(subName)},`, `${oneLine(companyName)} invites you to bid the ${oneLine(trade)} work on ${oneLine(jobName)}${due ? `. Bids are due ${oneLine(due)}` : ''}.`, 'Open the link to see the scope and drawings and enter your price for each item. You can also attach your own quote.'],
      link,
      'Open the bid request',
      `This private link is for you and works for ${days} days. Please do not forward it.`,
    ),
  };
}

// --- RFIs (src/services/rfis.js) ---------------------------------------------------------------------------------

/** An RFI sent to the engineer or architect, with the private link where they read it and type their answer. */
export function rfiEngineerEmail({ to, replyTo, companyName, engineerName, label, subject, jobName, sheet, question, due, link, days }) {
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      `${oneLine(label)}: ${oneLine(subject)} · ${oneLine(jobName)}`,
      [engineerName ? `Hello ${oneLine(engineerName)},` : 'Hello,', `${oneLine(companyName)} needs an answer to ${oneLine(label)} on ${oneLine(jobName)}${sheet ? ` (${oneLine(sheet)})` : ''}${due ? `, by ${oneLine(due)}` : ''}:`, oneLine(question).slice(0, 1500)],
      link,
      'Read it and answer',
      `This private link is for you and works for ${days} days. Please do not forward it.`,
    ),
  };
}

/** A sub's private link for a job: their RFIs and their submittals. */
export function rfiLinkEmail({ to, replyTo, companyName, subName, jobName, link, days }) {
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      `Your page for ${oneLine(jobName)}: RFIs and submittals`,
      [`Hello ${oneLine(subName)},`, `Use this link to send ${oneLine(companyName)} your questions (RFIs) about the plans for ${oneLine(jobName)}, upload your submittal packages, and see the answers and decisions.`],
      link,
      'Open your job page',
      `This private link is for you and works for ${days} days. Please do not forward it.`,
    ),
  };
}

/** Tells the sub who asked that their RFI has an answer. */
export function rfiAnsweredEmail({ to, replyTo, companyName, label, subject, jobName, answer, link }) {
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(`Answered: ${oneLine(label)} ${oneLine(subject)}`, [`${oneLine(label)} on ${oneLine(jobName)} has an answer:`, oneLine(answer).slice(0, 1500)], link, link ? 'Open your RFI page' : '', ''),
  };
}

// --- Submittals (src/services/submittals.js) -------------------------------------------------------------------

/** A submittal package sent to the architect or engineer, with the private link where they review it. */
export function submittalReviewEmail({ to, replyTo, companyName, reviewerName, label, title, specSection, jobName, rev, link, days }) {
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      `Submittal for review: ${oneLine(label)} ${oneLine(title)} · ${oneLine(jobName)}`,
      [reviewerName ? `Hello ${oneLine(reviewerName)},` : 'Hello,', `${oneLine(companyName)} asks you to review submittal ${oneLine(label)}${specSection ? ` (${oneLine(specSection)})` : ''} “${oneLine(title)}”, revision ${rev}, on ${oneLine(jobName)}.`, 'Open the link to download the package and give your decision.'],
      link,
      'Review the submittal',
      `This private link is for you and works for ${days} days. Please do not forward it.`,
    ),
  };
}

/** Tells the sub the company's decision on their package. */
export function submittalDecisionEmail({ to, replyTo, companyName, label, title, jobName, rev, decision, notes }) {
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(`${oneLine(decision)}: ${oneLine(label)} ${oneLine(title)}`, [`Your submittal ${oneLine(label)} “${oneLine(title)}”, revision ${rev}, on ${oneLine(jobName)}: ${oneLine(decision)}.`, notes ? oneLine(notes).slice(0, 1500) : ''].filter(Boolean), '', '', 'Open your job page to see it and upload a new revision if one is needed.'),
  };
}

/** Tells the company that a sub uploaded a package, or that the reviewer gave a decision. */
export function submittalInEmail({ to, what, label, title, jobName, link }) {
  return { to, ...message(`${oneLine(what)}: ${oneLine(label)} ${oneLine(title)}`, [`${oneLine(what)}: ${oneLine(label)} “${oneLine(title)}” on ${oneLine(jobName)}.`], link, 'Open the submittal', '') };
}

/** Tells the company that a sub asked an RFI, or that the engineer answered one. */
export function rfiInEmail({ to, what, label, subject, jobName, link }) {
  return { to, ...message(`${oneLine(what)}: ${oneLine(label)} ${oneLine(subject)}`, [`${oneLine(what)}: ${oneLine(label)} “${oneLine(subject)}” on ${oneLine(jobName)}.`], link, 'Open the RFI', '') };
}

/** Tells the person who set up a trade's bids that a sub sent a bid. */
export function bidInEmail({ to, subName, trade, jobName, total, link }) {
  return { to, ...message(`Bid in: ${oneLine(subName)} · ${oneLine(trade)}`, [`${oneLine(subName)} sent a bid of ${oneLine(total)} for ${oneLine(trade)} on ${oneLine(jobName)}.`], link, 'Compare the bids', '') };
}

/** Tells the person who sent a proposal that the client asked for changes, with the client's words. */
export function changesEmail({ to, title, jobName, message: words, link }) {
  return {
    to,
    ...message(`Changes asked: ${oneLine(title)}`, [`The client asked for changes to “${oneLine(title)}” for ${oneLine(jobName)}:`, oneLine(words)], link, 'Open the job', ''),
  };
}

/**
 * An invoice, sent to the client with its private link (src/services/invoices.js).
 * wording is the company's Invoice template, already filled in; the link and
 * the privacy line are always added here.
 */
const withDue = (paragraphs, dueWords) => (!dueWords || paragraphs.join(' ').includes(dueWords.replace(/^Due /, '')) ? paragraphs : [...paragraphs, `${dueWords}.`]);

export function invoiceEmail({ to, replyTo, companyName, number, jobName, clientName, title, amountDue, link, wording, dueWords }) {
  const hello = oneLine(clientName) ? `Hello ${oneLine(clientName)},` : 'Hello,';
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      wording?.subject || `Invoice ${number} for ${oneLine(jobName)}: ${amountDue}`,
      // The due date is always said, also under the company's own wording (dueWords: "Due Jan 12, 2027" or "Due on receipt"),
      // unless that wording already gives it with {{Due date}}.
      withDue(wording?.paragraphs?.length ? wording.paragraphs : [hello, `${oneLine(companyName)} sent you invoice ${number} for ${oneLine(jobName)}: ${oneLine(title)}, ${amountDue}.`], dueWords),
      link,
      'View invoice',
      // Invoice links last 15 days (src/services/invoices.js LINK_DAYS); the company can send a new one.
      'This private link is for you and works for 15 days. Please do not forward it.',
    ),
  };
}

/**
 * The client's confirmation that a payment was received (sent from Record a payment on a job's Money tab, to the
 * people the office picks). No link: it is a receipt, not a bill. `balance` is what is still due on the job after
 * this payment, or empty when it is paid in full.
 */
export function paymentReceiptEmail({ to, replyTo, companyName, jobName, clientName, amount, day, how, balance }) {
  const hello = oneLine(clientName) ? `Hello ${oneLine(clientName)},` : 'Hello,';
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      `Payment received for ${oneLine(jobName)}: ${amount}`,
      [
        hello,
        `${oneLine(companyName)} received your payment of ${amount} for ${oneLine(jobName)} on ${day}${how ? ` (${oneLine(how)})` : ''}.`,
        balance ? `Remaining balance on this job: ${balance}.` : 'This job is now paid in full.',
        'Thank you.',
      ],
      null,
      '',
      '',
    ),
  };
}

/**
 * The heads-up before a milestone's step, to the owner and the client. It
 * carries no link on purpose: it is a reminder, not a bill.
 * values: Step, Job name, Date, Payment, Amount (see runReminders).
 */
export function reminderEmail({ to, replyTo, companyName, wording, values }) {
  return {
    to,
    replyTo,
    fromName: companyName,
    ...message(
      wording?.subject || `${oneLine(values.Step)} for ${oneLine(values['Job name'])} is scheduled for ${values.Date}`,
      wording?.paragraphs?.length ? wording.paragraphs : ['Hello,', `${oneLine(values.Step)} for ${oneLine(values['Job name'])} is scheduled for ${values.Date}. The ${oneLine(values.Payment)} payment of ${values.Amount} will be invoiced when it is complete.`, 'This is only a reminder. Nothing is due yet.'],
      '',
      '',
      '',
    ),
  };
}
