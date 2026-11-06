// The trip lifecycle state machine + the transactional seams the course cares about:
//   (instant)   requested -> matched -> enroute -> completed
//   (bidding)   bidding   -> matched -> enroute -> completed   (see modules/bidding)
//   (scheduled) scheduled -> requested -> ...                  (dispatch, manual or relay sweep)
//   any pre-start | matched|enroute -> cancelled
//
// Every transition still writes a trip_events row in the SAME transaction as the state change (the
// UNTOUCHED outbox precursor — nothing publishes those). NEW async concerns (completion/cancel
// notifications) additionally write to the working outbox (src/db/events.js). Accept is guarded by
// an atomic conditional UPDATE so two drivers racing on one trip can never both win, and is now
// gated on driver approval (403 for an unapproved driver). Completion credits the driver via the
// wallet ledger inside the completion transaction — "trip completed" and "driver paid" commit or
// roll back together.
"use strict";

const config = require("../../config");
const { getDb } = require("../../db");
const { withIdempotency } = require("../../db/idempotency");
const { insertEvent: insertOutboxEvent } = require("../../db/events");
const repository = require("./repository");
const pricingService = require("../pricing/service");
const pricingRepository = require("../pricing/repository");
const paymentsService = require("../payments/service");
const walletService = require("../wallet/service");
const vehiclesService = require("../vehicles/service");
const driversService = require("../drivers/service");
const {
  NotFoundError,
  ForbiddenError,
  ConflictError,
  BadRequestError,
} = require("../../middleware/error");

function nowIso() {
  return new Date().toISOString();
}

function toPublicTrip(row) {
  return {
    id: row.id,
    rider_id: row.rider_id,
    driver_id: row.driver_id,
    pickup_addr: row.pickup_addr,
    pickup_lat: row.pickup_lat,
    pickup_lng: row.pickup_lng,
    dropoff_addr: row.dropoff_addr,
    dropoff_lat: row.dropoff_lat,
    dropoff_lng: row.dropoff_lng,
    zone_id: row.zone_id,
    vehicle_type_id: row.vehicle_type_id,
    ride_type: row.ride_type,
    status: row.status,
    distance_km: row.distance_km,
    fare_cents: row.fare_cents,
    max_fare_cents: row.max_fare_cents,
    scheduled_at: row.scheduled_at,
    cancelled_by: row.cancelled_by,
    cancel_reason_code: row.cancel_reason_code,
    cancelled_at: row.cancelled_at,
    requested_at: row.requested_at,
    matched_at: row.matched_at,
    completed_at: row.completed_at,
  };
}

function assertParticipant(trip, auth) {
  const isRider = auth.role === "rider" && trip.rider_id === auth.sub;
  const isDriver = auth.role === "driver" && trip.driver_id === auth.sub;
  const isAdmin = auth.role === "admin";
  if (!isRider && !isDriver && !isAdmin) {
    throw new ForbiddenError("you are not a participant on this trip");
  }
}

// The fare a completed trip charges. A bidding trip has its fare locked at accept time; otherwise
// compute it, applying the vehicle multiplier on top of zone surge.
function fareForCompletion(trip) {
  if (trip.fare_cents != null) return trip.fare_cents;
  const zone = pricingRepository.findZoneById(trip.zone_id);
  const vehicleType = vehiclesService.getById(trip.vehicle_type_id);
  const multiplier = vehicleType ? vehicleType.fare_multiplier : 1.0;
  const estMinutes = pricingService.estimateMinutes(trip.distance_km);
  return pricingService.computeFareCents(
    trip.distance_km,
    estMinutes,
    zone.surge_multiplier * multiplier
  );
}

function driverEarningOf(fareCents) {
  return Math.round(fareCents * (1 - config.platformCommissionPct / 100));
}

function validateCancelReason(reasonCode, role, trip) {
  if (reasonCode == null) return null;
  const reason = repository.findCancellationReason(reasonCode);
  if (!reason || reason.active !== 1) {
    throw new BadRequestError(`unknown cancellation reason "${reasonCode}"`);
  }
  if (reason.applies_to !== "both" && reason.applies_to !== role) {
    throw new BadRequestError(`cancellation reason "${reasonCode}" does not apply to a ${role}`);
  }
  const phase = trip.status === "enroute" ? "after_start" : "before_start";
  if (reason.phase !== "any" && reason.phase !== phase) {
    throw new BadRequestError(
      `cancellation reason "${reasonCode}" is not valid ${phase.replace("_", " ")}`
    );
  }
  return reason.slug;
}

function requestTrip(riderId, input, idempotencyKey, endpoint) {
  const { statusCode, body } = withIdempotency(idempotencyKey, endpoint, () => {
    // actor = `rider:${riderId}` (passed below) scopes the key to this rider
    const vehicleType = vehiclesService.resolveBySlug(input.vehicle_type); // 400 on unknown slug
    const rideType = input.ride_type === "bidding" ? "bidding" : "instant";

    if (rideType === "bidding" && (input.max_fare_cents == null || input.max_fare_cents <= 0)) {
      throw new BadRequestError("max_fare_cents is required for a bidding ride");
    }

    let scheduledAt = null;
    if (input.scheduled_at != null) {
      const when = new Date(input.scheduled_at);
      if (Number.isNaN(when.getTime())) {
        throw new BadRequestError("scheduled_at must be an ISO timestamp");
      }
      if (when.getTime() <= Date.now()) {
        throw new BadRequestError("scheduled_at must be in the future");
      }
      scheduledAt = when.toISOString();
    }

    // Status precedence: a scheduled ride waits as 'scheduled' until dispatched; otherwise a
    // bidding ride opens as 'bidding' and an instant ride as 'requested' (unchanged default).
    const status = scheduledAt ? "scheduled" : rideType === "bidding" ? "bidding" : "requested";

    const distanceKm = pricingService.haversineKm(
      input.pickup_lat,
      input.pickup_lng,
      input.dropoff_lat,
      input.dropoff_lng
    );
    const zone = pricingService.resolveZoneForPoint(input.pickup_lat, input.pickup_lng);

    const tripId = repository.insertTrip({
      riderId,
      pickupAddr: input.pickup_addr,
      pickupLat: input.pickup_lat,
      pickupLng: input.pickup_lng,
      dropoffAddr: input.dropoff_addr,
      dropoffLat: input.dropoff_lat,
      dropoffLng: input.dropoff_lng,
      zoneId: zone.id,
      vehicleTypeId: vehicleType.id,
      distanceKm,
      rideType,
      status,
      maxFareCents: rideType === "bidding" ? input.max_fare_cents : null,
      scheduledAt,
    });
    repository.insertEvent(tripId, `trip.${status}`, {
      trip_id: tripId,
      rider_id: riderId,
      zone_id: zone.id,
      vehicle_type_id: vehicleType.id,
      ride_type: rideType,
      distance_km: distanceKm,
    });

    return { statusCode: 201, body: toPublicTrip(repository.findById(tripId)) };
  }, `rider:${riderId}`);

  return { statusCode, body };
}

function acceptTrip(tripId, driverId, idempotencyKey, endpoint) {
  // Authorization gate (distinct from authentication): an unapproved driver is 403 here.
  driversService.assertApproved(driverId);

  const { statusCode, body } = withIdempotency(idempotencyKey, endpoint, () => {
    const existing = repository.findById(tripId);
    if (!existing) throw new NotFoundError(`trip ${tripId} not found`);

    const matchedAt = nowIso();
    const changes = repository.acceptAtomic(tripId, driverId, matchedAt);
    if (changes === 0) {
      throw new ConflictError(`trip ${tripId} is no longer available to accept`);
    }
    repository.insertEvent(tripId, "trip.matched", { trip_id: tripId, driver_id: driverId });

    return { statusCode: 200, body: toPublicTrip(repository.findById(tripId)) };
  }, `driver:${driverId}`);

  return { statusCode, body };
}

function startTrip(tripId, driverId) {
  const trip = repository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.driver_id !== driverId) throw new ForbiddenError("you are not the driver on this trip");
  if (trip.status !== "matched") {
    throw new ConflictError(`trip ${tripId} cannot start from status "${trip.status}"`);
  }

  const run = getDb().transaction(() => {
    const changes = repository.startAtomic(tripId, driverId);
    if (changes === 0) {
      throw new ConflictError(`trip ${tripId} cannot start from status "${trip.status}"`);
    }
    repository.insertEvent(tripId, "trip.enroute", { trip_id: tripId, driver_id: driverId });
    return toPublicTrip(repository.findById(tripId));
  });

  return run();
}

function completeTrip(tripId, driverId) {
  const trip = repository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.driver_id !== driverId) throw new ForbiddenError("you are not the driver on this trip");
  if (trip.status !== "enroute") {
    throw new ConflictError(`trip ${tripId} cannot complete from status "${trip.status}"`);
  }

  const fareCents = fareForCompletion(trip);
  const driverEarning = driverEarningOf(fareCents);

  // .immediate() because this transaction moves money (credits the driver's ledger) — correct even
  // under a hypothetical second writer. Trip completion, the rider charge, and the driver credit
  // all commit or roll back as one unit, in one SQLite file.
  const run = getDb().transaction(() => {
    const completedAt = nowIso();
    const changes = repository.completeAtomic(tripId, driverId, fareCents, completedAt);
    if (changes === 0) {
      throw new ConflictError(`trip ${tripId} cannot complete from status "${trip.status}"`);
    }

    const payment = paymentsService.chargeForTrip({
      tripId,
      riderId: trip.rider_id,
      amountCents: fareCents,
    });

    // The driver is paid the fare minus platform commission, into the append-only ledger.
    walletService.append("driver", driverId, "credit", driverEarning, "trip_earning", "trip", tripId);

    repository.insertEvent(tripId, "trip.completed", {
      trip_id: tripId,
      fare_cents: fareCents,
      payment_id: payment.id,
    });
    // Working outbox: the relay will notify the driver they were paid.
    insertOutboxEvent("trip.completed", "trip", tripId, {
      driver_id: driverId,
      rider_id: trip.rider_id,
      driver_earning_cents: driverEarning,
      fare_cents: fareCents,
    });

    return {
      trip: toPublicTrip(repository.findById(tripId)),
      payment: paymentsService.toPublicPayment(payment),
      driver_earning_cents: driverEarning,
    };
  });

  return run.immediate();
}

// Shared cancel core, parameterised by who cancels and which atomic UPDATE runs.
function cancelCore({ tripId, actorId, role, reasonCode, atomicFn }) {
  const trip = repository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);

  if (role === "rider" && trip.rider_id !== actorId) {
    throw new ForbiddenError("you are not the rider on this trip");
  }
  if (role === "driver" && trip.driver_id !== actorId) {
    throw new ForbiddenError("you are not the driver on this trip");
  }

  const cancellableStates =
    role === "rider"
      ? ["scheduled", "bidding", "requested", "matched"]
      : ["matched", "enroute"];
  if (!cancellableStates.includes(trip.status)) {
    throw new ConflictError(`trip ${tripId} cannot be cancelled from status "${trip.status}"`);
  }

  const validatedReason = validateCancelReason(reasonCode, role, trip);

  const run = getDb().transaction(() => {
    const cancelledAt = nowIso();
    const changes = atomicFn(cancelledAt, validatedReason);
    if (changes === 0) {
      throw new ConflictError(`trip ${tripId} cannot be cancelled from status "${trip.status}"`);
    }

    // Refund via the ledger: if a charge exists, mark it refunded AND credit the rider's wallet in
    // the same transaction.
    const refunded = paymentsService.refundForTrip(tripId);
    if (refunded) {
      walletService.append(
        "rider",
        trip.rider_id,
        "credit",
        refunded.amount_cents,
        "trip_refund",
        "trip",
        tripId
      );
    }

    repository.insertEvent(tripId, "trip.cancelled", {
      trip_id: tripId,
      cancelled_by: role,
      cancel_reason_code: validatedReason,
      refunded_payment_id: refunded ? refunded.id : null,
    });
    insertOutboxEvent("trip.cancelled", "trip", tripId, {
      cancelled_by: role,
      rider_id: trip.rider_id,
      driver_id: trip.driver_id,
      refunded_amount_cents: refunded ? refunded.amount_cents : 0,
    });

    return {
      trip: toPublicTrip(repository.findById(tripId)),
      refunded_payment: refunded ? paymentsService.toPublicPayment(refunded) : null,
    };
  });

  return run.immediate();
}

function cancelTrip(tripId, riderId, reasonCode) {
  return cancelCore({
    tripId,
    actorId: riderId,
    role: "rider",
    reasonCode,
    atomicFn: (cancelledAt, reason) =>
      repository.cancelByRiderAtomic(tripId, riderId, cancelledAt, reason),
  });
}

function driverCancelTrip(tripId, driverId, reasonCode) {
  return cancelCore({
    tripId,
    actorId: driverId,
    role: "driver",
    reasonCode,
    atomicFn: (cancelledAt, reason) =>
      repository.cancelByDriverAtomic(tripId, driverId, cancelledAt, reason),
  });
}

// Scheduled -> requested. Manual counterpart to the relay's sweep, so a rider can push a scheduled
// ride live on demand and tests are deterministic.
function dispatchTrip(tripId, riderId) {
  const trip = repository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.rider_id !== riderId) throw new ForbiddenError("you are not the rider on this trip");
  if (trip.status !== "scheduled") {
    throw new ConflictError(`trip ${tripId} is not scheduled (status "${trip.status}")`);
  }

  const run = getDb().transaction(() => {
    const changes = repository.dispatchScheduledAtomic(tripId);
    if (changes === 0) {
      throw new ConflictError(`trip ${tripId} is no longer scheduled`);
    }
    repository.insertEvent(tripId, "trip.requested", { trip_id: tripId, dispatched: true });
    insertOutboxEvent("trip.dispatched", "trip", tripId, {
      rider_id: trip.rider_id,
      trip_id: tripId,
    });
    return toPublicTrip(repository.findById(tripId));
  });

  return run();
}

function getTrip(tripId, auth) {
  const trip = repository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  assertParticipant(trip, auth);
  return toPublicTrip(trip);
}

function listTrips(auth, { page, size }) {
  const offset = (page - 1) * size;
  if (auth.role === "rider") {
    const items = repository.listForRider(auth.sub, { limit: size, offset });
    const total = repository.countForRider(auth.sub);
    return { items: items.map(toPublicTrip), total, page, size };
  }
  const items = repository.listForDriver(auth.sub, { limit: size, offset });
  const total = repository.countForDriver(auth.sub);
  return { items: items.map(toPublicTrip), total, page, size };
}

function listAvailable({ page, size }, vehicleTypeSlug) {
  const offset = (page - 1) * size;
  let vehicleTypeId = null;
  if (vehicleTypeSlug) {
    vehicleTypeId = vehiclesService.resolveBySlug(vehicleTypeSlug).id;
  }
  const items = repository.listAvailable({ vehicleTypeId, limit: size, offset });
  return { items: items.map(toPublicTrip), page, size };
}

module.exports = {
  requestTrip,
  acceptTrip,
  startTrip,
  completeTrip,
  cancelTrip,
  driverCancelTrip,
  dispatchTrip,
  getTrip,
  listTrips,
  listAvailable,
  toPublicTrip,
  assertParticipant,
  fareForCompletion,
  driverEarningOf,
};
