// The trip lifecycle, moved from the monolith (src/modules/trips/service.js + modules/bidding).
//   (instant)   requested -> matched -> enroute -> completed
//   (bidding)   bidding   -> matched -> enroute -> completed
//   (scheduled) scheduled -> requested -> ...      (manual dispatch or the scheduler)
//   pre-start (rider) | matched/enroute (driver) -> cancelled
//
// What changed in the move, and why:
//  * Calls to other services (Pricing, the monolith) happen OUTSIDE the database transaction,
//    so a slow network call never holds row locks.
//  * Money still lives in the monolith. Completing a trip asks the monolith to "settle" it
//    (charge rider + credit driver + notification event, one monolith transaction, keyed by trip
//    id so a repeat charges once) and THEN marks the trip completed here. If marking it completed
//    loses a race to a cancellation, we refund (a compensating action).
//  * Notification events go to the monolith's outbox over HTTP after our commit, best effort.
//  These cross-service steps are a simple first version: Area C turns them into a proper saga
//  with an outbox + RabbitMQ, and Area D adds retries.
"use strict";

const db = require("./db");
const repo = require("./repository");
const pricing = require("./clients/pricing");
const monolith = require("./clients/monolith");
const { NotFoundError, ForbiddenError, ConflictError, BadRequestError } = require("./errors");

const nowIso = () => new Date().toISOString();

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

function toPublicBid(row) {
  return {
    id: row.id,
    trip_id: row.trip_id,
    driver_id: row.driver_id,
    amount_cents: row.amount_cents,
    note: row.note,
    status: row.status,
    created_at: row.created_at,
    ...(row.trip_status !== undefined ? { trip_status: row.trip_status } : {}),
    ...(row.trip_ride_type !== undefined ? { trip_ride_type: row.trip_ride_type } : {}),
  };
}

function assertParticipant(trip, auth) {
  const isRider = auth.role === "rider" && trip.rider_id === auth.sub;
  const isDriver = auth.role === "driver" && trip.driver_id === auth.sub;
  if (!isRider && !isDriver && auth.role !== "admin") {
    throw new ForbiddenError("you are not a participant on this trip");
  }
}

// Best effort: a lost notification must not undo a committed trip change. (Area C: outbox.)
async function emit(type, tripId, payload, requestId) {
  try {
    await monolith.emitEvent(type, tripId, payload, requestId);
  } catch (err) {
    console.error(JSON.stringify({ level: "error", service: "trips", msg: "event not delivered", type, tripId, requestId, err: err.message }));
  }
}

// Idempotency-Key, scoped to a role-qualified actor ("rider:5"), checked and saved inside the
// caller's transaction (same rules as the monolith's src/db/idempotency.js).
async function withIdempotency(client, key, endpoint, actor, perform) {
  const scoped = key ? `${actor}:${key}` : null;
  if (scoped) {
    const existing = await repo.findIdempotencyKey(client, scoped);
    if (existing) {
      if (existing.endpoint !== endpoint) {
        throw new ConflictError("Idempotency-Key has already been used for a different request");
      }
      return { statusCode: existing.status_code, body: JSON.parse(existing.response_json), replayed: true };
    }
  }
  const result = await perform();
  if (scoped) await repo.saveIdempotencyKey(client, scoped, endpoint, result.statusCode, result.body);
  return { ...result, replayed: false };
}

// Postgres unique-violation -> 409 (a second request with the same key, or a duplicate bid).
function conflictOnUnique(message) {
  return (err) => {
    if (err && err.code === "23505") throw new ConflictError(message);
    throw err;
  };
}

// ---- request / accept / start / complete -----------------------------------------------------

async function requestTrip(riderId, input, idempotencyKey, endpoint, requestId) {
  const located = await pricing.locate(input, requestId); // 400 on an unknown vehicle_type
  const rideType = input.ride_type === "bidding" ? "bidding" : "instant";

  if (rideType === "bidding" && (input.max_fare_cents == null || input.max_fare_cents <= 0)) {
    throw new BadRequestError("max_fare_cents is required for a bidding ride");
  }
  let scheduledAt = null;
  if (input.scheduled_at != null) {
    const when = new Date(input.scheduled_at);
    if (Number.isNaN(when.getTime())) throw new BadRequestError("scheduled_at must be an ISO timestamp");
    if (when.getTime() <= Date.now()) throw new BadRequestError("scheduled_at must be in the future");
    scheduledAt = when.toISOString();
  }
  const status = scheduledAt ? "scheduled" : rideType === "bidding" ? "bidding" : "requested";

  return db.withTransaction((c) =>
    withIdempotency(c, idempotencyKey, endpoint, `rider:${riderId}`, async () => {
      const tripId = await repo.insertTrip(c, {
        riderId,
        pickupAddr: input.pickup_addr,
        pickupLat: input.pickup_lat,
        pickupLng: input.pickup_lng,
        dropoffAddr: input.dropoff_addr,
        dropoffLat: input.dropoff_lat,
        dropoffLng: input.dropoff_lng,
        zoneId: located.zone_id,
        vehicleTypeId: located.vehicle_type_id,
        distanceKm: located.distance_km,
        rideType,
        status,
        maxFareCents: rideType === "bidding" ? input.max_fare_cents : null,
        scheduledAt,
        requestedAt: nowIso(),
      });
      await repo.insertEvent(c, tripId, `trip.${status}`, {
        trip_id: tripId,
        rider_id: riderId,
        zone_id: located.zone_id,
        vehicle_type_id: located.vehicle_type_id,
        ride_type: rideType,
        distance_km: located.distance_km,
      });
      return { statusCode: 201, body: toPublicTrip(await repo.findById(c, tripId)) };
    })
  ).catch(conflictOnUnique("Idempotency-Key is being used by a request still in progress"));
}

async function acceptTrip(tripId, driverId, idempotencyKey, endpoint, requestId) {
  await monolith.assertDriverApproved(driverId, requestId); // 403 for an unapproved driver

  return db.withTransaction((c) =>
    withIdempotency(c, idempotencyKey, endpoint, `driver:${driverId}`, async () => {
      const existing = await repo.findById(c, tripId);
      if (!existing) throw new NotFoundError(`trip ${tripId} not found`);
      const changes = await repo.acceptAtomic(c, tripId, driverId, nowIso());
      if (changes === 0) throw new ConflictError(`trip ${tripId} is no longer available to accept`);
      await repo.insertEvent(c, tripId, "trip.matched", { trip_id: tripId, driver_id: driverId });
      return { statusCode: 200, body: toPublicTrip(await repo.findById(c, tripId)) };
    })
  ).catch(conflictOnUnique("Idempotency-Key is being used by a request still in progress"));
}

async function startTrip(tripId, driverId) {
  const trip = await repo.findById(db.pool, tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.driver_id !== driverId) throw new ForbiddenError("you are not the driver on this trip");
  if (trip.status !== "matched") throw new ConflictError(`trip ${tripId} cannot start from status "${trip.status}"`);

  return db.withTransaction(async (c) => {
    const changes = await repo.startAtomic(c, tripId, driverId);
    if (changes === 0) throw new ConflictError(`trip ${tripId} cannot start from status "${trip.status}"`);
    await repo.insertEvent(c, tripId, "trip.enroute", { trip_id: tripId, driver_id: driverId });
    return toPublicTrip(await repo.findById(c, tripId));
  });
}

// ---- trip completion saga -------------------------------------------------------------------
// started --settle--> settled --complete trip (same tx)--> completed
//                        \--lost a race (trip no longer enroute)--> compensating --refund--> refunded
// A transient failure (service down, timeout) leaves the saga where it is; the recovery sweep
// (recoverStuckSagas) moves it on later. Only a lost race is compensated with a refund.

const SAGA_TERMINAL = new Set(["completed", "refunded"]);
const SAGA_STALE_MS = Number(process.env.SAGA_STALE_MS || 10_000);
const SAGA_MAX_ATTEMPTS = Number(process.env.SAGA_MAX_ATTEMPTS || 20);

function sagaResult(saga, trip) {
  const s = JSON.parse(saga.settlement_json);
  return { trip: toPublicTrip(trip), payment: s.payment, driver_earning_cents: s.driver_earning_cents };
}

// Moves the saga as far as it can go right now. Safe to call again at any point, from anywhere:
// each step is idempotent (settle/refund keyed by trip id) and each state change is guarded.
async function advanceSaga(tripId, requestId) {
  for (let step = 0; step < 4; step++) {
    const saga = await repo.findSaga(db.pool, tripId);
    if (!saga || SAGA_TERMINAL.has(saga.state)) return saga;
    try {
      if (saga.state === "started") {
        const settlement = await monolith.settleTrip(
          { tripId, riderId: saga.rider_id, driverId: saga.driver_id, fareCents: saga.fare_cents },
          requestId
        );
        await repo.moveSaga(db.pool, tripId, "started", "settled", { settlementJson: JSON.stringify(settlement) });
      } else if (saga.state === "settled") {
        const settlement = JSON.parse(saga.settlement_json);
        const completed = await db.withTransaction(async (c) => {
          const changes = await repo.completeAtomic(c, tripId, saga.driver_id, saga.fare_cents, nowIso());
          if (changes === 0) return false;
          await repo.insertEvent(c, tripId, "trip.completed", {
            trip_id: tripId,
            fare_cents: saga.fare_cents,
            payment_id: settlement.payment.id,
          });
          await repo.moveSaga(c, tripId, "settled", "completed");
          return true;
        });
        if (!completed) {
          // Lost a race (e.g. the driver cancelled meanwhile): undo the charge.
          await repo.moveSaga(db.pool, tripId, "settled", "compensating");
        }
      } else if (saga.state === "compensating") {
        await monolith.refundTrip({ tripId, riderId: saga.rider_id }, requestId); // compensating action
        await repo.moveSaga(db.pool, tripId, "compensating", "refunded");
      }
    } catch (err) {
      await repo.recordSagaError(db.pool, tripId, err.message).catch(() => {});
      throw err;
    }
  }
  return repo.findSaga(db.pool, tripId);
}

async function completeTrip(tripId, driverId, requestId) {
  const trip = await repo.findById(db.pool, tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.driver_id !== driverId) throw new ForbiddenError("you are not the driver on this trip");

  let saga = await repo.findSaga(db.pool, tripId);

  // A repeat of a completion that already went through (e.g. the driver's app retried): same answer.
  if (trip.status === "completed" && saga && saga.state === "completed") return sagaResult(saga, trip);

  if (!saga) {
    if (trip.status !== "enroute") throw new ConflictError(`trip ${tripId} cannot complete from status "${trip.status}"`);
    // The fare is fixed ONCE, here, and stored: a retry must charge the same amount.
    const fareCents = trip.fare_cents != null ? trip.fare_cents : await pricing.fareFor(trip, requestId);
    await repo.insertSaga(db.pool, { tripId, riderId: trip.rider_id, driverId, fareCents, now: nowIso() });
  }

  saga = await advanceSaga(tripId, requestId);
  const now = await repo.findById(db.pool, tripId);
  if (saga.state === "completed") return sagaResult(saga, now);
  throw new ConflictError(`trip ${tripId} cannot complete from status "${now.status}"`);
}

// Called on a timer (server.js): finish any saga a crash or an outage left half-way.
async function recoverStuckSagas() {
  const olderThan = new Date(Date.now() - SAGA_STALE_MS).toISOString();
  const stuck = await repo.listStuckSagas(db.pool, olderThan, SAGA_MAX_ATTEMPTS);
  for (const s of stuck) {
    try {
      const after = await advanceSaga(s.trip_id, `saga-recovery-${s.trip_id}`);
      console.log(JSON.stringify({ level: "info", service: "trips", msg: "saga recovered",
        trip_id: s.trip_id, from: s.state, to: after && after.state }));
    } catch (err) {
      console.log(JSON.stringify({ level: "warn", service: "trips", msg: "saga still stuck",
        trip_id: s.trip_id, state: s.state, attempts: s.attempts + 1, err: err.message }));
    }
  }
  return stuck.length;
}

// ---- cancel -----------------------------------------------------------------------------------

async function validateCancelReason(reasonCode, role, trip) {
  if (reasonCode == null) return null;
  const reason = await repo.findCancellationReason(db.pool, reasonCode);
  if (!reason || reason.active !== 1) throw new BadRequestError(`unknown cancellation reason "${reasonCode}"`);
  if (reason.applies_to !== "both" && reason.applies_to !== role) {
    throw new BadRequestError(`cancellation reason "${reasonCode}" does not apply to a ${role}`);
  }
  const phase = trip.status === "enroute" ? "after_start" : "before_start";
  if (reason.phase !== "any" && reason.phase !== phase) {
    throw new BadRequestError(`cancellation reason "${reasonCode}" is not valid ${phase.replace("_", " ")}`);
  }
  return reason.slug;
}

async function cancelCore({ tripId, actorId, role, reasonCode, atomicFn, requestId }) {
  const trip = await repo.findById(db.pool, tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (role === "rider" && trip.rider_id !== actorId) throw new ForbiddenError("you are not the rider on this trip");
  if (role === "driver" && trip.driver_id !== actorId) throw new ForbiddenError("you are not the driver on this trip");
  const cancellable = role === "rider" ? ["scheduled", "bidding", "requested", "matched"] : ["matched", "enroute"];
  if (!cancellable.includes(trip.status)) {
    throw new ConflictError(`trip ${tripId} cannot be cancelled from status "${trip.status}"`);
  }
  const validatedReason = await validateCancelReason(reasonCode, role, trip);

  // 1. The state change, here.
  const cancelled = await db.withTransaction(async (c) => {
    const changes = await atomicFn(c, nowIso(), validatedReason);
    if (changes === 0) throw new ConflictError(`trip ${tripId} cannot be cancelled from status "${trip.status}"`);
    await repo.insertEvent(c, tripId, "trip.cancelled", {
      trip_id: tripId,
      cancelled_by: role,
      cancel_reason_code: validatedReason,
    });
    return toPublicTrip(await repo.findById(c, tripId));
  });

  // 2. Money + notification, in the monolith (refund if charged + trip.cancelled event, one tx there).
  const result = await monolith.settleCancellation(
    { tripId, riderId: trip.rider_id, driverId: trip.driver_id, cancelledBy: role },
    requestId
  );
  const refunded = result ? result.refunded_payment : null;
  if (refunded) {
    await repo.insertEvent(db.pool, tripId, "trip.refunded", { trip_id: tripId, refunded_payment_id: refunded.id });
  }
  return { trip: cancelled, refunded_payment: refunded };
}

function cancelTrip(tripId, riderId, reasonCode, requestId) {
  return cancelCore({
    tripId, actorId: riderId, role: "rider", reasonCode, requestId,
    atomicFn: (c, at, reason) => repo.cancelByRiderAtomic(c, tripId, riderId, at, reason),
  });
}

function driverCancelTrip(tripId, driverId, reasonCode, requestId) {
  return cancelCore({
    tripId, actorId: driverId, role: "driver", reasonCode, requestId,
    atomicFn: (c, at, reason) => repo.cancelByDriverAtomic(c, tripId, driverId, at, reason),
  });
}

// ---- scheduled rides --------------------------------------------------------------------------

async function dispatchOne(c, trip, via) {
  const changes = await repo.dispatchScheduledAtomic(c, trip.id);
  if (changes === 0) return false;
  await repo.insertEvent(c, trip.id, "trip.requested", { trip_id: trip.id, dispatched: true, ...(via ? { via } : {}) });
  return true;
}

async function dispatchTrip(tripId, riderId, requestId) {
  const trip = await repo.findById(db.pool, tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.rider_id !== riderId) throw new ForbiddenError("you are not the rider on this trip");
  if (trip.status !== "scheduled") throw new ConflictError(`trip ${tripId} is not scheduled (status "${trip.status}")`);

  const updated = await db.withTransaction(async (c) => {
    if (!(await dispatchOne(c, trip))) throw new ConflictError(`trip ${tripId} is no longer scheduled`);
    return toPublicTrip(await repo.findById(c, tripId));
  });
  await emit("trip.dispatched", tripId, { rider_id: trip.rider_id, trip_id: tripId }, requestId);
  return updated;
}

// The sweeper (moved from the monolith's relay): flips due scheduled trips to requested.
async function dispatchDueScheduledTrips(now = nowIso()) {
  const due = await repo.listDueScheduled(db.pool, now);
  let dispatched = 0;
  for (const trip of due) {
    const done = await db.withTransaction((c) => dispatchOne(c, trip, "scheduler"));
    if (done) {
      dispatched += 1;
      await emit("trip.dispatched", trip.id, { rider_id: trip.rider_id, trip_id: trip.id });
    }
  }
  return dispatched;
}

// ---- reads ------------------------------------------------------------------------------------

async function getTrip(tripId, auth) {
  const trip = await repo.findById(db.pool, tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  assertParticipant(trip, auth);
  return toPublicTrip(trip);
}

async function listTrips(auth, { page, size }) {
  const offset = (page - 1) * size;
  if (auth.role === "rider") {
    const [items, total] = await Promise.all([
      repo.listForRider(db.pool, auth.sub, { limit: size, offset }),
      repo.countForRider(db.pool, auth.sub),
    ]);
    return { items: items.map(toPublicTrip), total, page, size };
  }
  const [items, total] = await Promise.all([
    repo.listForDriver(db.pool, auth.sub, { limit: size, offset }),
    repo.countForDriver(db.pool, auth.sub),
  ]);
  return { items: items.map(toPublicTrip), total, page, size };
}

async function listAvailable({ page, size }, vehicleTypeSlug, requestId) {
  let vehicleTypeId = null;
  if (vehicleTypeSlug) {
    vehicleTypeId = await pricing.vehicleTypeIdForSlug(vehicleTypeSlug, requestId);
    if (!vehicleTypeId) throw new BadRequestError(`unknown vehicle_type "${vehicleTypeSlug}"`);
  }
  const items = await repo.listAvailable(db.pool, { vehicleTypeId, limit: size, offset: (page - 1) * size });
  return { items: items.map(toPublicTrip), page, size };
}

async function listAll({ page, size }) {
  const [items, total] = await Promise.all([
    repo.listAll(db.pool, { limit: size, offset: (page - 1) * size }),
    repo.countAll(db.pool),
  ]);
  return { items: items.map(toPublicTrip), total, page, size };
}

// ---- bidding (moved from src/modules/bidding) -------------------------------------------------

// Area D test hook: a pause between placeBid's check and its insert (0 = off, the normal case).
// It only WIDENS the race window so the race can be shown on demand; it creates no new race.
let bidRaceWindowMs = 0;
function setBidRaceWindow(ms) {
  bidRaceWindowMs = Math.max(0, Math.min(Number(ms) || 0, 5000));
  return bidRaceWindowMs;
}
const pauseForRaceWindow = () => (bidRaceWindowMs > 0 ? new Promise((r) => setTimeout(r, bidRaceWindowMs)) : null);

async function placeBid(tripId, driverId, { amount_cents, note }, requestId) {
  await monolith.assertDriverApproved(driverId, requestId); // a network call: outside the transaction
  // Area D race fix: the check and the insert happen in ONE transaction, with the trip row
  // share-locked from the check until the commit (repo.findTripForBidLocked). Before, they were two
  // separate steps, and a bid accepted in between left this bid 'pending' on a matched trip.
  const id = await db.withTransaction(async (c) => {
    const trip = await repo.findTripForBidLocked(c, tripId);
    if (trip == null) throw new NotFoundError(`trip ${tripId} not found`);
    if (trip.status === "bidding") {
      if (typeof trip.max_fare_cents === "number" && amount_cents > trip.max_fare_cents) {
        throw new BadRequestError(`bid exceeds the rider's max fare of ${trip.max_fare_cents}`);
      }
    } else {
      throw new ConflictError(`trip ${tripId} is not open for bids (status "${trip.status}")`);
    }
    await pauseForRaceWindow(); // Area D test hook: the lock is held across the widened gap
    return repo
      .insertBid(c, { tripId, driverId, amountCents: amount_cents, note })
      .catch(conflictOnUnique("you already have a bid on this trip"));
  });
  return toPublicBid(await repo.findBidById(db.pool, id));
}

async function listBidsForTrip(tripId, riderId) {
  const trip = await repo.findById(db.pool, tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.rider_id !== riderId) throw new ForbiddenError("you are not the rider on this trip");
  return (await repo.listBidsForTrip(db.pool, tripId)).map(toPublicBid);
}

async function acceptBid(tripId, bidId, riderId, requestId) {
  const trip = await repo.findById(db.pool, tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.rider_id !== riderId) throw new ForbiddenError("you are not the rider on this trip");
  if (trip.status !== "bidding") throw new ConflictError(`trip ${tripId} is not open for bid acceptance (status "${trip.status}")`);
  const bid = await repo.findBidById(db.pool, bidId);
  if (!bid || bid.trip_id !== tripId) throw new NotFoundError(`bid ${bidId} not found on this trip`);

  const { tripRow, losers } = await db.withTransaction(async (c) => {
    // Two single-winner claims: the trip (one accepted bid per trip) and the bid (accept vs withdraw).
    if ((await repo.matchFromBidding(c, tripId, bid.driver_id, bid.amount_cents, nowIso())) === 0) {
      throw new ConflictError(`trip ${tripId} is no longer open (another bid was accepted)`);
    }
    if ((await repo.acceptBidAtomic(c, bidId, tripId)) === 0) {
      throw new ConflictError(`bid ${bidId} is no longer pending`);
    }
    const loserIds = await repo.listOtherPendingDrivers(c, tripId, bidId);
    await repo.rejectOtherBids(c, tripId, bidId);
    await repo.insertEvent(c, tripId, "trip.matched", { trip_id: tripId, driver_id: bid.driver_id, via: "bid", bid_id: bidId });
    return { tripRow: await repo.findById(c, tripId), losers: loserIds };
  });

  await emit("bid.accepted", tripId, {
    winning_bid_id: bidId,
    winner_driver_id: bid.driver_id,
    loser_driver_ids: losers,
    rider_id: riderId,
    amount_cents: bid.amount_cents,
  }, requestId);

  return {
    trip: { id: tripRow.id, status: tripRow.status, driver_id: tripRow.driver_id, fare_cents: tripRow.fare_cents },
    bid: toPublicBid(await repo.findBidById(db.pool, bidId)),
  };
}

async function withdrawBid(tripId, bidId, driverId) {
  const bid = await repo.findBidById(db.pool, bidId);
  if (!bid || bid.trip_id !== tripId) throw new NotFoundError(`bid ${bidId} not found on this trip`);
  if (bid.driver_id !== driverId) throw new ForbiddenError("you are not the owner of this bid");
  if ((await repo.withdrawBidAtomic(db.pool, bidId, driverId)) === 0) {
    throw new ConflictError(`bid ${bidId} is no longer pending`);
  }
  return toPublicBid(await repo.findBidById(db.pool, bidId));
}

async function listBidsForDriver(driverId, { page, size }) {
  const [rows, total] = await Promise.all([
    repo.listBidsForDriver(db.pool, driverId, { limit: size, offset: (page - 1) * size }),
    repo.countBidsForDriver(db.pool, driverId),
  ]);
  return { items: rows.map(toPublicBid), total, page, size };
}

module.exports = {
  setBidRaceWindow,
  toPublicTrip, toPublicBid, requestTrip, acceptTrip, startTrip, completeTrip, recoverStuckSagas, cancelTrip,
  driverCancelTrip, dispatchTrip, dispatchDueScheduledTrips, getTrip, listTrips, listAvailable,
  listAll, placeBid, listBidsForTrip, acceptBid, withdrawBid, listBidsForDriver,
};
