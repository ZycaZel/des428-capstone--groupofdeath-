// SQL only — including the conditional UPDATEs that ARE the concurrency control for this module.
// No "SELECT then check in JS then UPDATE" anywhere here: every state transition is a single
// UPDATE with the precondition baked into its WHERE clause, and the caller decides what a
// changes === 0 result means (lost the race vs. never existed vs. wrong participant).
//
// Enrichment: insertTrip now carries vehicle_type/ride_type/schedule; a new matchFromBidding is
// the bid-accept sibling of acceptAtomic; dispatchScheduledAtomic flips scheduled -> requested;
// cancel is parameterised so a rider or a driver can cancel with a structured reason.
"use strict";

const { getDb } = require("../../db");

function insertTrip({
  riderId,
  pickupAddr,
  pickupLat,
  pickupLng,
  dropoffAddr,
  dropoffLat,
  dropoffLng,
  zoneId,
  vehicleTypeId,
  distanceKm,
  rideType = "instant",
  status = "requested",
  maxFareCents = null,
  scheduledAt = null,
}) {
  const info = getDb()
    .prepare(
      `INSERT INTO trips
         (rider_id, pickup_addr, pickup_lat, pickup_lng, dropoff_addr, dropoff_lat, dropoff_lng,
          zone_id, vehicle_type_id, distance_km, ride_type, status, max_fare_cents, scheduled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      riderId,
      pickupAddr,
      pickupLat,
      pickupLng,
      dropoffAddr,
      dropoffLat,
      dropoffLng,
      zoneId,
      vehicleTypeId,
      distanceKm,
      rideType,
      status,
      maxFareCents,
      scheduledAt
    );
  return info.lastInsertRowid;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM trips WHERE id = ?").get(id);
}

function listForRider(riderId, { limit, offset }) {
  return getDb()
    .prepare("SELECT * FROM trips WHERE rider_id = ? ORDER BY id DESC LIMIT ? OFFSET ?")
    .all(riderId, limit, offset);
}

function countForRider(riderId) {
  return getDb().prepare("SELECT COUNT(*) AS n FROM trips WHERE rider_id = ?").get(riderId).n;
}

function listForDriver(driverId, { limit, offset }) {
  return getDb()
    .prepare("SELECT * FROM trips WHERE driver_id = ? ORDER BY id DESC LIMIT ? OFFSET ?")
    .all(driverId, limit, offset);
}

function countForDriver(driverId) {
  return getDb().prepare("SELECT COUNT(*) AS n FROM trips WHERE driver_id = ?").get(driverId).n;
}

// Open work a driver can pick up: instant trips awaiting a driver + bidding trips still open.
// Optional vehicle-type filter.
function listAvailable({ vehicleTypeId, limit, offset }) {
  if (vehicleTypeId) {
    return getDb()
      .prepare(
        `SELECT * FROM trips
         WHERE ((status = 'requested' AND ride_type = 'instant') OR status = 'bidding')
           AND driver_id IS NULL AND vehicle_type_id = ?
         ORDER BY id DESC LIMIT ? OFFSET ?`
      )
      .all(vehicleTypeId, limit, offset);
  }
  return getDb()
    .prepare(
      `SELECT * FROM trips
       WHERE ((status = 'requested' AND ride_type = 'instant') OR status = 'bidding')
         AND driver_id IS NULL
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(limit, offset);
}

function listAll({ limit, offset }) {
  return getDb().prepare("SELECT * FROM trips ORDER BY id DESC LIMIT ? OFFSET ?").all(limit, offset);
}

function countAll() {
  return getDb().prepare("SELECT COUNT(*) AS n FROM trips").get().n;
}

// THE lost-update guard: exactly one of two concurrent accepts can flip a 'requested' instant trip
// with no driver to 'matched' with this driver. changes === 0 means someone else already got it
// (or it was never available) — the caller tells those apart.
function acceptAtomic(tripId, driverId, matchedAt) {
  return getDb()
    .prepare(
      `UPDATE trips
       SET driver_id = ?, status = 'matched', matched_at = ?
       WHERE id = ? AND status = 'requested' AND ride_type = 'instant' AND driver_id IS NULL`
    )
    .run(driverId, matchedAt, tripId).changes;
}

// The bid-accept sibling of acceptAtomic: exactly one accept flips a 'bidding' trip to 'matched'
// with the winning driver and the locked bid fare. Same single-winner conditional-UPDATE shape.
function matchFromBidding(tripId, driverId, fareCents, matchedAt) {
  return getDb()
    .prepare(
      `UPDATE trips
       SET driver_id = ?, status = 'matched', fare_cents = ?, matched_at = ?
       WHERE id = ? AND status = 'bidding' AND driver_id IS NULL`
    )
    .run(driverId, fareCents, matchedAt, tripId).changes;
}

// Scheduled -> requested. Conditional so a double-dispatch (manual + relay sweep) is a no-op.
function dispatchScheduledAtomic(tripId) {
  return getDb()
    .prepare("UPDATE trips SET status = 'requested' WHERE id = ? AND status = 'scheduled'")
    .run(tripId).changes;
}

function listDueScheduled(nowIso, limit = 100) {
  return getDb()
    .prepare(
      "SELECT * FROM trips WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY id ASC LIMIT ?"
    )
    .all(nowIso, limit);
}

function startAtomic(tripId, driverId) {
  return getDb()
    .prepare(
      `UPDATE trips
       SET status = 'enroute'
       WHERE id = ? AND driver_id = ? AND status = 'matched'`
    )
    .run(tripId, driverId).changes;
}

function completeAtomic(tripId, driverId, fareCents, completedAt) {
  return getDb()
    .prepare(
      `UPDATE trips
       SET status = 'completed', fare_cents = ?, completed_at = ?
       WHERE id = ? AND driver_id = ? AND status = 'enroute'`
    )
    .run(fareCents, completedAt, tripId, driverId).changes;
}

// Rider cancel: legal from any pre-start state (scheduled/bidding/requested/matched).
function cancelByRiderAtomic(tripId, riderId, cancelledAt, reasonCode) {
  return getDb()
    .prepare(
      `UPDATE trips
       SET status = 'cancelled', cancelled_by = 'rider', cancel_reason_code = ?, cancelled_at = ?
       WHERE id = ? AND rider_id = ?
         AND status IN ('scheduled', 'bidding', 'requested', 'matched')`
    )
    .run(reasonCode ?? null, cancelledAt, tripId, riderId).changes;
}

// Driver cancel: legal from matched/enroute (a driver only holds a trip once matched).
function cancelByDriverAtomic(tripId, driverId, cancelledAt, reasonCode) {
  return getDb()
    .prepare(
      `UPDATE trips
       SET status = 'cancelled', cancelled_by = 'driver', cancel_reason_code = ?, cancelled_at = ?
       WHERE id = ? AND driver_id = ? AND status IN ('matched', 'enroute')`
    )
    .run(reasonCode ?? null, cancelledAt, tripId, driverId).changes;
}

// Trip lifecycle events go to trip_events — the UNTOUCHED outbox precursor. New async concerns use
// src/db/events.js (the working outbox) instead; do not wire a relay onto trip_events.
function insertEvent(tripId, type, payload) {
  getDb()
    .prepare("INSERT INTO trip_events (trip_id, type, payload_json) VALUES (?, ?, ?)")
    .run(tripId, type, JSON.stringify(payload));
}

function findCancellationReason(slug) {
  return getDb().prepare("SELECT * FROM cancellation_reasons WHERE slug = ?").get(slug);
}

function listCancellationReasons(role) {
  if (role) {
    return getDb()
      .prepare(
        `SELECT * FROM cancellation_reasons
         WHERE active = 1 AND applies_to IN (?, 'both') ORDER BY id`
      )
      .all(role);
  }
  return getDb()
    .prepare("SELECT * FROM cancellation_reasons WHERE active = 1 ORDER BY id")
    .all();
}

module.exports = {
  insertTrip,
  findById,
  listForRider,
  countForRider,
  listForDriver,
  countForDriver,
  listAvailable,
  listAll,
  countAll,
  acceptAtomic,
  matchFromBidding,
  dispatchScheduledAtomic,
  listDueScheduled,
  startAtomic,
  completeAtomic,
  cancelByRiderAtomic,
  cancelByDriverAtomic,
  insertEvent,
  findCancellationReason,
  listCancellationReasons,
};
