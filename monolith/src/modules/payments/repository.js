// SQL only. Called both from payments/routes.js (read path) and from trips/service.js, where
// insertCharge/refund run inside the SAME db.transaction() as the trip's state change — that's
// what "transactional completion" means in practice: one connection, one transaction, functions
// from two modules writing through it.
"use strict";

const { getDb } = require("../../db");

function insertPayment({ tripId, riderId, amountCents, status, providerRef }) {
  const info = getDb()
    .prepare(
      `INSERT INTO payments (trip_id, rider_id, amount_cents, status, provider_ref)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(tripId, riderId, amountCents, status, providerRef);
  return info.lastInsertRowid;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM payments WHERE id = ?").get(id);
}

function findChargedByTripId(tripId) {
  return getDb()
    .prepare("SELECT * FROM payments WHERE trip_id = ? AND status = 'charged'")
    .get(tripId);
}

function markRefunded(paymentId) {
  return getDb()
    .prepare("UPDATE payments SET status = 'refunded' WHERE id = ? AND status = 'charged'")
    .run(paymentId).changes;
}

module.exports = { insertPayment, findById, findChargedByTripId, markRefunded };
