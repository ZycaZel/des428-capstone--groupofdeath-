// SQL only for the append-only wallet ledger. There is deliberately NO mutable balance column and
// no UPDATE here — the ledger is insert-only. Balance is derived (balanceOf) and the O(1) running
// cache (lastBalanceAfter) is written into each row at append time by the service.
"use strict";

const { getDb } = require("../../db");

// Balance = SUM(±amount_cents) over every row for an account. This is the source of truth the
// reconciliation invariant checks the cached balance_after against.
function balanceOf(accountType, accountId) {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(CASE direction WHEN 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS balance
       FROM wallet_ledger
       WHERE account_type = ? AND account_id = ?`
    )
    .get(accountType, accountId);
  return row.balance;
}

// The O(1) running-balance cache: the balance_after of the most recent row for this account, or
// null when the account has no rows yet (a fresh account's balance is 0).
function lastBalanceAfter(accountType, accountId) {
  const row = getDb()
    .prepare(
      `SELECT balance_after FROM wallet_ledger
       WHERE account_type = ? AND account_id = ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(accountType, accountId);
  return row ? row.balance_after : null;
}

function insertLedger({
  accountType,
  accountId,
  direction,
  amountCents,
  balanceAfter,
  reason,
  refType,
  refId,
}) {
  const info = getDb()
    .prepare(
      `INSERT INTO wallet_ledger
         (account_type, account_id, direction, amount_cents, balance_after, reason, ref_type, ref_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      accountType,
      accountId,
      direction,
      amountCents,
      balanceAfter,
      reason,
      refType ?? null,
      refId ?? null
    );
  return info.lastInsertRowid;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM wallet_ledger WHERE id = ?").get(id);
}

function listForAccount(accountType, accountId, { limit, offset }) {
  return getDb()
    .prepare(
      `SELECT * FROM wallet_ledger
       WHERE account_type = ? AND account_id = ?
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(accountType, accountId, limit, offset);
}

function countForAccount(accountType, accountId) {
  return getDb()
    .prepare("SELECT COUNT(*) AS n FROM wallet_ledger WHERE account_type = ? AND account_id = ?")
    .get(accountType, accountId).n;
}

// Used by tests/relay to find the ledger row a trip earning/refund produced.
function findByRef(accountType, accountId, reason, refType, refId) {
  return getDb()
    .prepare(
      `SELECT * FROM wallet_ledger
       WHERE account_type = ? AND account_id = ? AND reason = ? AND ref_type = ? AND ref_id = ?`
    )
    .get(accountType, accountId, reason, refType, refId);
}

module.exports = {
  balanceOf,
  lastBalanceAfter,
  insertLedger,
  findById,
  listForAccount,
  countForAccount,
  findByRef,
};
