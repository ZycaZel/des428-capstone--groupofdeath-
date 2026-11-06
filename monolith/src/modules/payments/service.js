// Simulated payment provider: no real gateway, just a deterministic provider_ref and a status
// column. chargeForTrip/refundForTrip are called from trips/service.js *inside* its own
// db.transaction — they must stay plain synchronous SQL (no I/O, no await) so they can safely
// participate in someone else's transaction.
"use strict";

const { randomUUID } = require("node:crypto");
const repository = require("./repository");
const { NotFoundError, ForbiddenError } = require("../../middleware/error");

function toPublicPayment(row) {
  return {
    id: row.id,
    trip_id: row.trip_id,
    rider_id: row.rider_id,
    amount_cents: row.amount_cents,
    status: row.status,
    provider_ref: row.provider_ref,
    created_at: row.created_at,
  };
}

// Charges the fare for a trip. Intended to be called from inside trips/service.js's completion
// transaction so "trip completed" and "payment charged" are atomic together.
function chargeForTrip({ tripId, riderId, amountCents }) {
  const providerRef = `SIM-CHG-${randomUUID()}`;
  const id = repository.insertPayment({
    tripId,
    riderId,
    amountCents,
    status: "charged",
    providerRef,
  });
  return repository.findById(id);
}

// Simulated top-up gateway. Returns a provider reference for the wallet to record against its
// `topup` credit. No `payments` row is created — those model trip charges/refunds; a wallet
// top-up is a funding event on the ledger, not a trip charge. Kept here so the "talk to the
// payment provider" concern stays in one module.
function simulateTopup(amountCents) {
  return {
    provider_ref: `SIM-TOPUP-${randomUUID()}`,
    amount_cents: amountCents,
    status: "succeeded",
  };
}

// Refunds the charged payment for a trip, if one exists. Cancel is only legal from
// requested/matched (pre-completion) state, so in the current state machine there is never a
// charged payment to refund on a cancel — this stays defensive/idempotent-safe on purpose, so it
// keeps behaving correctly if a future course week adds a pre-auth/hold step before completion.
function refundForTrip(tripId) {
  const payment = repository.findChargedByTripId(tripId);
  if (!payment) return null;
  repository.markRefunded(payment.id);
  return repository.findById(payment.id);
}

// findTrip: async (tripId) => trip | null  (the Trips service, injected by the route)
async function getPayment(paymentId, auth, findTrip) {
  const payment = repository.findById(paymentId);
  if (!payment) throw new NotFoundError(`payment ${paymentId} not found`);

  if (auth.role === "rider" && payment.rider_id === auth.sub) {
    return toPublicPayment(payment);
  }
  if (auth.role === "driver") {
    const trip = await findTrip(payment.trip_id);
    if (trip && trip.driver_id === auth.sub) {
      return toPublicPayment(payment);
    }
  }
  throw new ForbiddenError("you are not a participant on this payment's trip");
}

module.exports = { chargeForTrip, simulateTopup, refundForTrip, getPayment, toPublicPayment };
