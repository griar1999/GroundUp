// src/services/bankaccounts.js
// Money > Statement > Accounts (owner, 2026-12-22: "Bank and credit card accounts are connected but I don't see all the
// transactions and current balances for each one"). Serves GET /api/bank-accounts and /api/bank-accounts/:id/lines
// (src/app.js) for accountsScreen in public/app.js.
// Reads recon_accounts, recon_statements and recon_lines (every line of every month, uploaded or from the bank feed),
// and plaid_items / plaid_accounts to ask Plaid for each connected account's balance (src/services/plaid.js).
//
// Rules, and why:
//   * Money people only (financials.view), like Reconcile. The Plaid tokens are read with system access because their
//     rows are for connection managers; only this company's rows are read, and only balances leave.
//   * Balances come from Plaid's /accounts/get at the moment the screen opens (Plaid's latest copy from the bank, not a
//     paid live balance check) and are never stored. A bank that does not answer simply shows no balance.
//   * A card's "current" balance is what is owed on it; a bank account's is what is in it. Amounts leave in cents.
//   * Lines keep Reconcile's sign: money out negative, money in positive. "Explained" is Reconcile's own test (SETTLED).

import { withSystem } from '../db/tenant.js';
import { HttpError } from '../errors.js';
import { SETTLED } from './reconcile.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 200;
const toCents = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? null : Math.round(Number(n) * 100));

/** Every bank and card account with its line count and first and last day (balance null until addBalances). */
export async function listAccounts(tx) {
  const accounts = (await tx.query(
    `SELECT a.id, a.name, a.kind, count(l.id)::int AS lines, to_char(min(l.txn_date), 'YYYY-MM-DD') AS "firstDate",
            to_char(max(l.txn_date), 'YYYY-MM-DD') AS "lastDate", count(l.id) FILTER (WHERE NOT ${SETTLED})::int AS open
       FROM recon_accounts a LEFT JOIN recon_statements s ON s.account_id = a.id LEFT JOIN recon_lines l ON l.statement_id = s.id
      GROUP BY a.id ORDER BY a.kind, lower(a.name)`,
  )).rows;
  for (const a of accounts) a.balance = null;
  return accounts;
}

/**
 * Adds each connected account's balance from the bank. Called after the person's own read has finished: the tokens
 * are read in a separate system transaction, never nested inside theirs.
 */
export async function addBalances(accounts, ctx, { db, plaid, connectors }) {
  if (!plaid) return accounts;
  const byRecon = new Map(accounts.map((a) => [a.id, a]));
  const items = (await withSystem(db, (sys) => sys.query(
    `SELECT i.id, i.token_cipher, i.last_synced_at AS "lastSynced", coalesce(json_agg(json_build_object('accountId', p.account_id, 'recon', p.recon_account_id, 'mask', p.mask)) FILTER (WHERE p.account_id IS NOT NULL), '[]') AS accounts
       FROM plaid_items i LEFT JOIN plaid_accounts p ON p.item_id = i.id WHERE i.company_id = $1 GROUP BY i.id`,
    [ctx.companyId],
  ))).rows;
  await Promise.all(items.map(async (item) => {
    try {
      const { accessToken } = await connectors.open(item.token_cipher);
      const answer = await plaid.accounts(accessToken);
      for (const acct of answer.accounts ?? []) {
        const link = item.accounts.find((x) => x.accountId === acct.account_id);
        const a = link?.recon && byRecon.get(link.recon);
        if (!a) continue;
        a.mask = link.mask;
        a.lastSynced = item.lastSynced;
        a.balance = {
          currentCents: toCents(acct.balances?.current),
          availableCents: toCents(acct.balances?.available),
          limitCents: toCents(acct.balances?.limit),
          currency: acct.balances?.iso_currency_code ?? 'USD',
        };
      }
    } catch (err) {
      // The kind of failure only: never tokens or amounts.
      console.error(`Bank balance not read: ${err?.code ?? err?.plaidCode ?? err?.name ?? 'error'}`);
    }
  }));
  return accounts;
}

/** One account's lines, newest first, 200 at a time (before: the last line's "date|id" from the page before), with search. */
export async function accountLines(tx, id, { q = '', before = '' } = {}) {
  if (!UUID.test(String(id))) throw new HttpError(404, 'account_not_found');
  const [beforeDate, beforeId] = String(before).split('|');
  const after = /^\d{4}-\d{2}-\d{2}$/.test(beforeDate ?? '') && UUID.test(beforeId ?? '');
  const words = String(q).trim().slice(0, 80);
  const rows = (await tx.query(
    `SELECT l.id, to_char(l.txn_date, 'YYYY-MM-DD') AS date, l.description, l.amount_cents::bigint AS "amountCents", l.check_number AS "checkNumber",
            l.statement_id AS "statementId", l.plaid_txn_id IS NOT NULL AS "fromFeed", ${SETTLED} AS explained
       FROM recon_lines l JOIN recon_statements s ON s.id = l.statement_id
      WHERE s.account_id = $1
        AND ($2 = '' OR l.description ILIKE '%' || $2 || '%' OR l.check_number = $2 OR to_char(abs(l.amount_cents) / 100.0, 'FM999999990.00') LIKE $2 || '%')
        AND (NOT $3 OR (l.txn_date, l.id) < ($4::date, $5::uuid))
      ORDER BY l.txn_date DESC, l.id DESC LIMIT ${PAGE + 1}`,
    [id, words.replace(/[%_\\]/g, ''), after, after ? beforeDate : '1900-01-01', after ? beforeId : '00000000-0000-0000-0000-000000000000'],
  )).rows.map((r) => ({ ...r, amountCents: Number(r.amountCents) }));
  const more = rows.length > PAGE;
  return { lines: rows.slice(0, PAGE), more };
}
