// Driver withdrawals. Requesting one places a HOLD immediately — a ledger debit — so the money is
// reserved the moment the request is made, not when an admin approves. This is the money-side
// mirror of the bid-accept race: two concurrent full-balance withdrawals both try to debit, but
// the second's balance_after would go negative, so wallet.append throws and exactly one succeeds.
// Admin approve leaves the hold; admin reject appends a compensating withdrawal_reversal credit.
"use strict";

const { getDb } = require("../../db");
const repository = require("./repository");
const walletService = require("../wallet/service");
const driversService = require("../drivers/service");
const { insertEvent: insertOutboxEvent } = require("../../db/events");
const { NotFoundError, ConflictError } = require("../../middleware/error");

function nowIso() {
  return new Date().toISOString();
}

function toPublicWithdrawal(row) {
  return {
    id: row.id,
    driver_id: row.driver_id,
    amount_cents: row.amount_cents,
    status: row.status,
    ledger_debit_id: row.ledger_debit_id,
    decided_at: row.decided_at,
    created_at: row.created_at,
  };
}

function requestWithdrawal(driverId, amountCents) {
  driversService.requireExisting(driverId);

  // .immediate() — money moves. The hold (debit) and the request row commit together; if funds are
  // insufficient the append throws and the whole thing rolls back.
  const run = getDb().transaction(() => {
    const withdrawalId = repository.insertWithdrawal({ driverId, amountCents, ledgerDebitId: null });
    // Throws ConflictError('insufficient funds') if the hold would drive the balance negative.
    const debit = walletService.append(
      "driver",
      driverId,
      "debit",
      amountCents,
      "withdrawal",
      "withdrawal",
      withdrawalId
    );
    repository.setLedgerDebitId(withdrawalId, debit.id);
    insertOutboxEvent("withdrawal.requested", "withdrawal", withdrawalId, {
      driver_id: driverId,
      amount_cents: amountCents,
    });
    return toPublicWithdrawal(repository.findById(withdrawalId));
  });

  return run.immediate();
}

function listForDriver(driverId, { page, size }) {
  const offset = (page - 1) * size;
  const rows = repository.listForDriver(driverId, { limit: size, offset });
  const total = repository.countForDriver(driverId);
  return { items: rows.map(toPublicWithdrawal), total, page, size };
}

function listByStatus(status, { page, size }) {
  const offset = (page - 1) * size;
  const rows = repository.listByStatus(status, { limit: size, offset });
  const total = repository.countByStatus(status);
  return { items: rows.map(toPublicWithdrawal), total, page, size };
}

// Admin approve: the hold is already in place, so approving just records the decision.
function approve(withdrawalId) {
  const withdrawal = repository.findById(withdrawalId);
  if (!withdrawal) throw new NotFoundError(`withdrawal ${withdrawalId} not found`);

  const run = getDb().transaction(() => {
    const changes = repository.decideAtomic(withdrawalId, "approved", nowIso());
    if (changes === 0) {
      throw new ConflictError(`withdrawal ${withdrawalId} is no longer pending`);
    }
    insertOutboxEvent("withdrawal.approved", "withdrawal", withdrawalId, {
      driver_id: withdrawal.driver_id,
      amount_cents: withdrawal.amount_cents,
    });
    return toPublicWithdrawal(repository.findById(withdrawalId));
  });

  return run.immediate();
}

// Admin reject: record the decision AND append a compensating reversal credit that restores the
// held funds — the classic compensating transaction.
function reject(withdrawalId) {
  const withdrawal = repository.findById(withdrawalId);
  if (!withdrawal) throw new NotFoundError(`withdrawal ${withdrawalId} not found`);

  const run = getDb().transaction(() => {
    const changes = repository.decideAtomic(withdrawalId, "rejected", nowIso());
    if (changes === 0) {
      throw new ConflictError(`withdrawal ${withdrawalId} is no longer pending`);
    }
    walletService.append(
      "driver",
      withdrawal.driver_id,
      "credit",
      withdrawal.amount_cents,
      "withdrawal_reversal",
      "withdrawal",
      withdrawalId
    );
    insertOutboxEvent("withdrawal.rejected", "withdrawal", withdrawalId, {
      driver_id: withdrawal.driver_id,
      amount_cents: withdrawal.amount_cents,
    });
    return toPublicWithdrawal(repository.findById(withdrawalId));
  });

  return run.immediate();
}

module.exports = {
  requestWithdrawal,
  listForDriver,
  listByStatus,
  approve,
  reject,
  toPublicWithdrawal,
};
