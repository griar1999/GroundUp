// src/services/plaid.js
// The bank feed through Plaid (owner, 2026-12-12): connect Bank of the Sierra (or the AMEX card) once, read-only, and
// its transactions arrive in Reconcile every day instead of uploaded statements.
//
// How it fits:
//   * createPlaid(env) talks to Plaid's API with the company app's PLAID_CLIENT_ID / PLAID_SECRET (Worker secrets;
//     PLAID_ENV 'sandbox' or 'production'). Without them the feed is simply not offered.
//   * Settings > Connections > Plaid (public/app.js) asks for a link token, opens Plaid Link in the browser (Plaid's own
//     window: the bank sign-in goes to Plaid, never to Tectura), and sends back the one-time public token, which is
//     traded here for the access token. That token is sealed with CONNECTIONS_KEY (src/services/connections.js) and
//     kept in plaid_items (db/migrations/0064_plaid.sql); it never reaches the browser.
//   * syncItem pulls what changed since the last sync (/transactions/sync) into recon_lines, under a "Bank feed" month
//     of the account's Reconcile account, then runs the same matching as an uploaded statement
//     (src/services/reconcile.js autoMatch and labelLikeBefore). The Worker's daily run calls syncAll.
//
// Rules, and why:
//   * Amounts: Plaid gives money out as positive; Reconcile keeps money out negative, in cents.
//   * Pending transactions are skipped: they come again, posted, with their own id.
//   * Months already uploaded as statements are left alone: only transactions after the account's last uploaded
//     statement month are added, so nothing is counted twice.
//   * A line someone has matched or explained is never changed or removed by a later Plaid change.
//   * In sandbox (PLAID_ENV not 'production') every account gets its own "Sandbox ·" Reconcile account and nothing is
//     matched, so Plaid's test transactions can never mix with the company's real books.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';
import { autoMatch, labelFromCardLedger, labelLikeBefore } from './reconcile.js';

const FEED_FILE = 'Bank feed';

/** Plaid's API for one app, or null when the app's keys are not set. */
export function createPlaid(env = {}, fetchFn = fetch) {
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) return null;
  const base = env.PLAID_ENV === 'production' ? 'https://production.plaid.com' : 'https://sandbox.plaid.com';
  const call = async (path, body) => {
    const res = await fetchFn(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Plaid's own words for the person (for example "the bank needs you to sign in again"), never the keys.
      const err = new HttpError(502, 'plaid_failed', data.display_message || data.error_message || 'The bank connection did not answer. Try again.');
      err.plaidCode = data.error_code;
      throw err;
    }
    return data;
  };
  return {
    // Sandbox banks are Plaid's test banks with made-up transactions (owner, 2026-12-12: "let's test the sandbox").
    sandbox: env.PLAID_ENV !== 'production',
    linkToken: (userId) => call('/link/token/create', {
      client_name: 'Tectura', language: 'en', country_codes: ['US'], products: ['transactions'],
      user: { client_user_id: userId }, transactions: { days_requested: 730 },
    }).then((d) => d.link_token),
    exchange: (publicToken) => call('/item/public_token/exchange', { public_token: publicToken }),
    accounts: (accessToken) => call('/accounts/get', { access_token: accessToken }),
    institution: (id) => call('/institutions/get_by_id', { institution_id: id, country_codes: ['US'] }).then((d) => d.institution?.name ?? '').catch(() => ''),
    sync: (accessToken, cursor) => call('/transactions/sync', { access_token: accessToken, count: 500, ...(cursor ? { cursor } : {}) }),
    remove: (accessToken) => call('/item/remove', { access_token: accessToken }),
  };
}

const unavailable = () => new HttpError(503, 'plaid_unavailable', 'The bank feed is not set up yet.');
const cents = (amount) => -Math.round(Number(amount) * 100);
const monthOf = (day) => `${day.slice(0, 7)}-01`;

/** The company's bank connections with their accounts, for the Plaid screen. */
export async function listItems(tx, plaid) {
  const items = (await tx.query(
    `SELECT i.id, i.institution, i.last_error AS "lastError",
            to_char(i.last_synced_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD HH24:MI') AS "lastSynced",
            COALESCE((SELECT json_agg(json_build_object('name', a.name, 'mask', a.mask, 'kind', a.kind,
                        'reconAccount', (SELECT r.name FROM recon_accounts r WHERE r.id = a.recon_account_id)) ORDER BY a.name)
                        FROM plaid_accounts a WHERE a.item_id = i.id), '[]') AS accounts
       FROM plaid_items i ORDER BY i.created_at`,
  )).rows;
  return { available: plaid !== null, sandbox: plaid?.sandbox === true, consentText: CONSENT_TEXT, items };
}

// What the owner agrees to before Plaid opens (the Privacy Policy, public/privacy.html section 3a, says the same).
export const CONSENT_TEXT = "I authorize Tectura to access and store this account's transactions through Plaid to reconcile our books, as described in the Privacy Policy.";

/**
 * A link token for Plaid Link in the browser. Refused unless the owner ticked the consent box; each consent is kept in
 * the audit log with who gave it and when (Plaid's review asks that consent is obtained and recorded).
 */
export async function linkToken(tx, ctx, plaid, consent) {
  if (!plaid) throw unavailable();
  if (consent !== true) throw new HttpError(400, 'consent_required', 'Tick the box to authorize Tectura before connecting a bank.');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'plaid.consent', target: CONSENT_TEXT.slice(0, 200) });
  return { linkToken: await plaid.linkToken(ctx.userId) };
}

/**
 * Keeps a new bank connection: trades the public token, seals the access token, and ties each account to a
 * Reconcile account (the company's only one of that kind when there is exactly one, as Elite has one bank account
 * with its statements; otherwise a new one named after the bank and the account's last digits).
 * @returns the item's id, for the first sync
 */
export async function connectItem(tx, ctx, plaid, connectors, publicToken) {
  if (!plaid) throw unavailable();
  if (typeof publicToken !== 'string' || publicToken.length < 10 || publicToken.length > 300) throw new HttpError(400, 'invalid_plaid', 'Connect the bank again.');
  const { access_token: accessToken, item_id: itemId } = await plaid.exchange(publicToken);
  const info = await plaid.accounts(accessToken);
  const institution = info.item?.institution_id ? await plaid.institution(info.item.institution_id) : '';
  const cipher = await connectors.seal({ accessToken });
  const item = (await tx.query(
    `INSERT INTO plaid_items (company_id, item_id, institution, token_cipher, created_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, item_id) DO UPDATE SET token_cipher = EXCLUDED.token_cipher, institution = EXCLUDED.institution, last_error = ''
     RETURNING id`,
    [ctx.companyId, itemId, institution.slice(0, 120), cipher, ctx.userId],
  )).rows[0];
  for (const a of info.accounts ?? []) {
    const kind = a.type === 'credit' ? 'card' : a.type === 'depository' ? 'bank' : null;
    if (!kind) continue;
    const same = (await tx.query('SELECT id FROM recon_accounts WHERE kind = $1 ORDER BY created_at', [kind])).rows;
    const taken = new Set((await tx.query('SELECT recon_account_id AS id FROM plaid_accounts WHERE recon_account_id IS NOT NULL')).rows.map((r) => r.id));
    // A test bank never feeds a real account: its made-up transactions go to their own "Sandbox ·" account.
    let recon = !plaid.sandbox && same.length === 1 && !taken.has(same[0].id) ? same[0].id : null;
    if (!recon) {
      const name = `${plaid.sandbox ? 'Sandbox · ' : ''}${institution || a.name || 'Bank'} ••${a.mask ?? ''}`.trim().slice(0, 60);
      recon = (await tx.query(
        `INSERT INTO recon_accounts (company_id, name, kind) VALUES ($1, $2, $3)
         ON CONFLICT (company_id, lower(name)) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [ctx.companyId, name, kind],
      )).rows[0].id;
    }
    await tx.query(
      `INSERT INTO plaid_accounts (company_id, item_id, account_id, name, mask, kind, recon_account_id) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (company_id, account_id) DO UPDATE SET item_id = EXCLUDED.item_id, name = EXCLUDED.name, mask = EXCLUDED.mask`,
      [ctx.companyId, item.id, a.account_id, String(a.official_name || a.name || '').slice(0, 120), String(a.mask ?? '').slice(0, 8), kind, recon],
    );
  }
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'plaid.connected', target: institution || 'Bank' });
  return item.id;
}

/**
 * Pulls what changed at the bank since the last sync into Reconcile, then matches it. Runs as the system role for one
 * company's item (sys must only touch that company's rows: every query names the company).
 * @returns how many lines were added
 */
export async function syncItem(sys, companyId, itemUuid, plaid, connectors) {
  if (!plaid) throw unavailable();
  const item = (await sys.query('SELECT id, token_cipher, sync_cursor FROM plaid_items WHERE company_id = $1 AND id = $2', [companyId, itemUuid])).rows[0];
  if (!item) throw new HttpError(404, 'plaid_not_found');
  const { accessToken } = await connectors.open(item.token_cipher);
  const accounts = new Map((await sys.query('SELECT account_id, recon_account_id FROM plaid_accounts WHERE company_id = $1 AND item_id = $2', [companyId, item.id])).rows.map((r) => [r.account_id, r.recon_account_id]));
  // Per Reconcile account: the first day after its last uploaded statement month; the feed starts there.
  const startOf = new Map();
  for (const recon of new Set(accounts.values())) {
    if (!recon) continue;
    const last = (await sys.query(`SELECT to_char(max(month) + interval '1 month', 'YYYY-MM-DD') AS d FROM recon_statements WHERE company_id = $1 AND account_id = $2 AND file_name <> $3`, [companyId, recon, FEED_FILE])).rows[0].d;
    startOf.set(recon, last ?? '0000-01-01');
  }
  // One lookup per account and month, not per transaction: a first sync can bring two years of a card's history.
  const statements = new Map();
  const statementFor = async (recon, day) => {
    const month = monthOf(day);
    const key = `${recon}|${month}`;
    if (statements.has(key)) return statements.get(key);
    const found = (await sys.query('SELECT id, file_name FROM recon_statements WHERE company_id = $1 AND account_id = $2 AND month = $3', [companyId, recon, month])).rows[0];
    const id = found ? (found.file_name === FEED_FILE ? found.id : null)
      : (await sys.query('INSERT INTO recon_statements (company_id, account_id, month, file_name) VALUES ($1, $2, $3, $4) RETURNING id', [companyId, recon, month, FEED_FILE])).rows[0].id;
    statements.set(key, id);
    return id;
  };
  // Every page is read from Plaid first and only then written, as Plaid advises: writing between pages made the read
  // slow enough that a bank still loading its history (American Express, Dec 15) changed the data mid-read. When that
  // happens anyway, Plaid answers TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION and the whole read starts over from the
  // saved place, waiting a little longer each time (2, 4, 8, 16 seconds).
  const pause = plaid.retryWaitMs ?? 2000;
  let cursor = item.sync_cursor;
  let added_ = [];
  let modified = [];
  let removed = [];
  for (let attempt = 0; ; attempt++) {
    cursor = item.sync_cursor;
    added_ = []; modified = []; removed = [];
    try {
      for (let page = 0; page < 100; page++) {
        const data = await plaid.sync(accessToken, cursor);
        added_.push(...(data.added ?? []));
        modified.push(...(data.modified ?? []));
        removed.push(...(data.removed ?? []));
        cursor = data.next_cursor ?? cursor;
        if (!data.has_more) break;
      }
      break;
    } catch (err) {
      if (err.plaidCode !== 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') throw err;
      if (attempt >= 4) throw new HttpError(503, 'plaid_still_loading', `The bank is still sending its history to Plaid (tried ${new Date().toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' })}). Press Sync again in a few minutes; it is also tried every night.`);
      if (pause) await new Promise((done) => setTimeout(done, pause * 2 ** attempt));
    }
  }
  // Then written, in date order so each month's lines keep the bank's order. A line is kept once (ON CONFLICT on
  // plaid_txn_id); a line someone already explained or matched is never changed or removed by the bank.
  let added = 0;
  try {
    // Grouped by statement month and saved 200 at a time, each new line after the month's last one.
    const byStatement = new Map();
    for (const t of added_.sort((x, y) => String(x.date).localeCompare(String(y.date)))) {
      const recon = accounts.get(t.account_id);
      if (!recon || t.pending || !t.date || t.date < startOf.get(recon)) continue;
      const statement = await statementFor(recon, t.date);
      if (!statement) continue;
      if (!byStatement.has(statement)) byStatement.set(statement, []);
      byStatement.get(statement).push(t);
    }
    for (const [statement, list] of byStatement) {
      for (let at = 0; at < list.length; at += 200) {
        const part = list.slice(at, at + 200);
        const inserted = await sys.query(
          `INSERT INTO recon_lines (company_id, statement_id, position, txn_date, description, amount_cents, check_number, plaid_txn_id)
           SELECT $1, $2, (SELECT COALESCE(max(position), -1) FROM recon_lines WHERE statement_id = $2) + n, d::date, w, a, c, i
             FROM unnest($3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[]) WITH ORDINALITY AS t(d, w, a, c, i, n)
           ON CONFLICT DO NOTHING RETURNING id`,
          [companyId, statement, part.map((t) => t.date), part.map((t) => String(t.name || t.merchant_name || 'Bank transaction').slice(0, 300)), part.map((t) => cents(t.amount)), part.map((t) => String(t.check_number ?? '').slice(0, 20)), part.map((t) => String(t.transaction_id).slice(0, 100))],
        );
        added += inserted.rows.length;
      }
    }
    for (const t of modified) {
      if (t.pending) continue;
      await sys.query(
        `UPDATE recon_lines SET txn_date = $3, description = $4, amount_cents = $5
          WHERE company_id = $1 AND plaid_txn_id = $2 AND check_id IS NULL AND qb_payment_id IS NULL AND project_id IS NULL AND category = '' AND note = ''
            AND NOT EXISTS (SELECT 1 FROM recon_line_splits sp WHERE sp.line_id = recon_lines.id)`,
        [companyId, t.transaction_id, t.date, String(t.name || t.merchant_name || 'Bank transaction').slice(0, 300), cents(t.amount)],
      );
    }
    for (const t of removed) {
      await sys.query(
        `DELETE FROM recon_lines l WHERE company_id = $1 AND plaid_txn_id = $2 AND check_id IS NULL AND qb_payment_id IS NULL AND project_id IS NULL AND category = '' AND note = ''
           AND NOT EXISTS (SELECT 1 FROM recon_line_splits sp WHERE sp.line_id = l.id)`,
        [companyId, t.transaction_id],
      );
    }
    await sys.query("UPDATE plaid_items SET sync_cursor = $3, last_synced_at = now(), last_error = '' WHERE company_id = $1 AND id = $2", [companyId, item.id, cursor]);
  } catch (err) {
    // Rolled back with the rest; the caller writes the problem down (syncAll, POST /api/plaid/items/:id/sync).
    throw err;
  }
  // Test transactions are never matched to the company's real checks or QuickBooks payments. A card's lines are
  // labelled from the card ledger on every sync, so a job filled in on the spreadsheet later still reaches them.
  if (!plaid.sandbox) {
    if (added > 0) await autoMatch(sys, companyId);
    await labelFromCardLedger(sys, companyId);
    if (added > 0) await labelLikeBefore(sys, companyId);
  }
  return added;
}

/** Disconnects a bank: Plaid forgets the access, and the item goes. The lines already in Reconcile stay. */
export async function removeItem(tx, ctx, plaid, connectors, id) {
  const item = (await tx.query('SELECT id, token_cipher, institution FROM plaid_items WHERE id = $1', [id])).rows[0];
  if (!item) throw new HttpError(404, 'plaid_not_found');
  if (plaid) {
    const { accessToken } = await connectors.open(item.token_cipher);
    await plaid.remove(accessToken).catch(() => {});
  }
  await tx.query('DELETE FROM plaid_items WHERE id = $1', [id]);
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'plaid.disconnected', target: item.institution || 'Bank' });
}

/** The daily run: every company's bank connections, one at a time. One failing bank does not stop the others. */
export async function syncAll({ db, plaid, connectors, withSystem }) {
  if (!plaid) return 0;
  const items = await withSystem(db, async (sys) => (await sys.query('SELECT company_id, id FROM plaid_items')).rows);
  let added = 0;
  for (const it of items) {
    try {
      added += await withSystem(db, (sys) => syncItem(sys, it.company_id, it.id, plaid, connectors));
    } catch (err) {
      // The sync's own transaction was undone, so the problem is written down in one of its own.
      await withSystem(db, (sys) => sys.query('UPDATE plaid_items SET last_error = $3 WHERE company_id = $1 AND id = $2', [it.company_id, it.id, String(err.message).slice(0, 300)])).catch(() => {});
    }
  }
  return added;
}
