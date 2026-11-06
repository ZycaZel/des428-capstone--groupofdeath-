// The wallet: an append-only ledger whose balance is derived, never dual-written. `append` is the
// single mutation, and it MUST run inside the caller's transaction (topup/withdrawal/completion
// all wrap it in db.transaction(...).immediate()). It computes the new balance_after from the
// previous row's cache in O(1), guards it against going negative (the debit guard — the CHECK
// constraint backstops it), and inserts one row. Because there is no standalone balance column,
// the classic dual-write hazard (a bare balance updated separately from its history) cannot exist.
"use strict";

const repository = require("./repository");
const paymentsService = require("../payments/service");
const { withIdempotency } = require("../../db/idempotency");
const { ConflictError } = require("../../middleware/error");

function toPublicEntry(row) {
  return {
    id: row.id,
    account_type: row.account_type,
    account_id: row.account_id,
    direction: row.direction,
    amount_cents: row.amount_cents,
    balance_after: row.balance_after,
    reason: row.reason,
    ref_type: row.ref_type,
    ref_id: row.ref_id,
    created_at: row.created_at,
  };
}

// MUST be called inside a transaction. Returns the inserted ledger row.
function append(accountType, accountId, direction, amountCents, reason, refType, refId) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new ConflictError("ledger amount must be a positive integer");
  }
  const prev = repository.lastBalanceAfter(accountType, accountId) ?? 0;
  const delta = direction === "credit" ? amountCents : -amountCents;
  const balanceAfter = prev + delta;
  if (balanceAfter < 0) {
    throw new ConflictError("insufficient funds");
  }
  const id = repository.insertLedger({
    accountType,
    accountId,
    direction,
    amountCents,
    balanceAfter,
    reason,
    refType,
    refId,
  });
  return repository.findById(id);
}

function balanceOf(accountType, accountId) {
  return repository.balanceOf(accountType, accountId);
}

function getWallet(accountType, accountId, { page = 1, size = 50 } = {}) {
  const offset = (page - 1) * size;
  const entries = repository.listForAccount(accountType, accountId, { limit: size, offset });
  const total = repository.countForAccount(accountType, accountId);
  return {
    balance_cents: repository.balanceOf(accountType, accountId),
    entries: entries.map(toPublicEntry),
    total,
    page,
    size,
  };
}

// Simulated gateway top-up. Idempotency-Key honored so a retried top-up credits exactly once.
function topup(accountType, accountId, amountCents, idempotencyKey, endpoint) {
  const { statusCode, body } = withIdempotency(idempotencyKey, endpoint, () => {
    const gateway = paymentsService.simulateTopup(amountCents);
    const entry = append(accountType, accountId, "credit", amountCents, "topup", "topup", null);
    return {
      statusCode: 201,
      body: {
        provider_ref: gateway.provider_ref,
        balance_cents: repository.balanceOf(accountType, accountId),
        entry: toPublicEntry(entry),
      },
    };
  }, `${accountType}:${accountId}`);
  return { statusCode, body };
}

module.exports = { append, balanceOf, getWallet, topup, toPublicEntry };
