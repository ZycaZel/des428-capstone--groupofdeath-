// SQL only. The decision UPDATE is conditional (status = 'pending') so an admin approve and reject
// racing on the same withdrawal resolve to exactly one winner.
"use strict";

const { getDb } = require("../../db");

function insertWithdrawal({ driverId, amountCents, ledgerDebitId }) {
  const info = getDb()
    .prepare(
      `INSERT INTO withdrawals (driver_id, amount_cents, ledger_debit_id)
       VALUES (?, ?, ?)`
    )
    .run(driverId, amountCents, ledgerDebitId ?? null);
  return info.lastInsertRowid;
}

function setLedgerDebitId(id, ledgerDebitId) {
  return getDb()
    .prepare("UPDATE withdrawals SET ledger_debit_id = ? WHERE id = ?")
    .run(ledgerDebitId, id).changes;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM withdrawals WHERE id = ?").get(id);
}

function listForDriver(driverId, { limit, offset }) {
  return getDb()
    .prepare("SELECT * FROM withdrawals WHERE driver_id = ? ORDER BY id DESC LIMIT ? OFFSET ?")
    .all(driverId, limit, offset);
}

function countForDriver(driverId) {
  return getDb()
    .prepare("SELECT COUNT(*) AS n FROM withdrawals WHERE driver_id = ?")
    .get(driverId).n;
}

function listByStatus(status, { limit, offset }) {
  if (status) {
    return getDb()
      .prepare("SELECT * FROM withdrawals WHERE status = ? ORDER BY id DESC LIMIT ? OFFSET ?")
      .all(status, limit, offset);
  }
  return getDb()
    .prepare("SELECT * FROM withdrawals ORDER BY id DESC LIMIT ? OFFSET ?")
    .all(limit, offset);
}

function countByStatus(status) {
  if (status) {
    return getDb().prepare("SELECT COUNT(*) AS n FROM withdrawals WHERE status = ?").get(status).n;
  }
  return getDb().prepare("SELECT COUNT(*) AS n FROM withdrawals").get().n;
}

// Exactly one decision (approve or reject) can move a pending withdrawal.
function decideAtomic(id, status, decidedAt) {
  return getDb()
    .prepare(
      "UPDATE withdrawals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'"
    )
    .run(status, decidedAt, id).changes;
}

module.exports = {
  insertWithdrawal,
  setLedgerDebitId,
  findById,
  listForDriver,
  countForDriver,
  listByStatus,
  countByStatus,
  decideAtomic,
};
