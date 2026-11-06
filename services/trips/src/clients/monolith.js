// Calls back into the monolith, which still owns drivers, payments, the wallet and notifications.
// All go to /internal/* endpoints that exist only inside the Docker network (nginx blocks them).
"use strict";

const config = require("../config");
const { callJson } = require("./http");
const { ForbiddenError, NotFoundError } = require("../errors");

const call = (method, path, body, requestId) => callJson("monolith", config.monolithUrl, method, path, body, requestId);

// The authorization gate: an unapproved driver may not accept or bid (403), exactly as before.
async function assertDriverApproved(driverId, requestId) {
  const driver = await call("GET", `/internal/drivers/${driverId}`, undefined, requestId);
  if (!driver) throw new NotFoundError(`driver ${driverId} not found`);
  if (driver.approval_status !== "approved") {
    throw new ForbiddenError("driver is not approved yet");
  }
  return driver;
}

// Money for a completed trip: charge the rider + credit the driver + record the event, in ONE
// monolith transaction. Keyed by trip id on the monolith side, so calling it twice charges once.
function settleTrip({ tripId, riderId, driverId, fareCents }, requestId) {
  return call("POST", "/internal/settlements", {
    trip_id: tripId,
    rider_id: riderId,
    driver_id: driverId,
    fare_cents: fareCents,
  }, requestId);
}

// After a cancellation: refund the rider if the trip was charged AND queue the trip.cancelled
// notification, in ONE monolith transaction (as the monolith did before). Returns
// { refunded_payment } (null when there was nothing to refund).
function settleCancellation({ tripId, riderId, driverId, cancelledBy }, requestId) {
  return call("POST", "/internal/trip-cancellations", {
    trip_id: tripId,
    rider_id: riderId,
    driver_id: driverId,
    cancelled_by: cancelledBy,
  }, requestId);
}

// Compensating action only: undo a charge for a trip that did NOT end up completed.
async function refundTrip({ tripId, riderId }, requestId) {
  const r = await call("POST", "/internal/refunds", { trip_id: tripId, rider_id: riderId }, requestId);
  return r ? r.refunded_payment : null;
}

// Hand a domain event to the monolith's outbox so its relay can notify riders/drivers.
// Plain HTTP for now; Area C replaces this with an outbox + RabbitMQ.
function emitEvent(type, tripId, payload, requestId) {
  return call("POST", "/internal/events", {
    type,
    aggregate_type: "trip",
    aggregate_id: tripId,
    payload,
  }, requestId);
}

module.exports = { assertDriverApproved, settleTrip, settleCancellation, refundTrip, emitEvent };
