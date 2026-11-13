// SQL only, ported from the monolith's trips + bidding repositories to PostgreSQL.
// Every function takes `q` first: the pool, or a transaction client from db.withTransaction(),
// so the caller decides what runs in one transaction.
//
// The concurrency guards are UNCHANGED in shape: each state change is ONE conditional UPDATE whose
// WHERE clause is the precondition. In Postgres, a second concurrent UPDATE on the same row waits
// for the first to commit, then re-checks its WHERE clause against the new row, so exactly one
// racer matches (rowCount 1) and the other gets rowCount 0 -> 409. No read-then-write gap.
"use strict";
const { randomUUID } = require("node:crypto");
const TRIP_COLS = `id, rider_id, driver_id, pickup_addr, pickup_lat, pickup_lng, dropoff_addr,
  dropoff_lat, dropoff_lng, zone_id, vehicle_type_id, ride_type, status, distance_km, fare_cents,
  max_fare_cents, scheduled_at, cancelled_by, cancel_reason_code, cancelled_at, requested_at,
  matched_at, completed_at`;

const one = (r) => r.rows[0];
const count = (r) => Number(r.rows[0].n); // COUNT(*) is a bigint, which pg returns as a string

// ---- trips ----------------------------------------------------------------------------------

async function insertTrip(q, t) {
  const r = await q.query(
    `INSERT INTO trips
       (rider_id, pickup_addr, pickup_lat, pickup_lng, dropoff_addr, dropoff_lat, dropoff_lng,
        zone_id, vehicle_type_id, distance_km, ride_type, status, max_fare_cents, scheduled_at,
        requested_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     RETURNING id`,
    [t.riderId, t.pickupAddr, t.pickupLat, t.pickupLng, t.dropoffAddr, t.dropoffLat, t.dropoffLng,
      t.zoneId, t.vehicleTypeId, t.distanceKm, t.rideType, t.status, t.maxFareCents, t.scheduledAt,
      t.requestedAt]
  );
  return one(r).id;
}

async function findById(q, id) {
  return one(await q.query(`SELECT ${TRIP_COLS} FROM trips WHERE id = $1`, [id]));
}

async function listForRider(q, riderId, { limit, offset }) {
  return (await q.query(
    `SELECT ${TRIP_COLS} FROM trips WHERE rider_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`,
    [riderId, limit, offset]
  )).rows;
}

async function countForRider(q, riderId) {
  return count(await q.query("SELECT COUNT(*) AS n FROM trips WHERE rider_id = $1", [riderId]));
}

async function listForDriver(q, driverId, { limit, offset }) {
  return (await q.query(
    `SELECT ${TRIP_COLS} FROM trips WHERE driver_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`,
    [driverId, limit, offset]
  )).rows;
}

async function countForDriver(q, driverId) {
  return count(await q.query("SELECT COUNT(*) AS n FROM trips WHERE driver_id = $1", [driverId]));
}

// Open work a driver can pick up: instant trips awaiting a driver + bidding trips still open.
async function listAvailable(q, { vehicleTypeId, limit, offset }) {
  const where = `((status = 'requested' AND ride_type = 'instant') OR status = 'bidding')
                 AND driver_id IS NULL`;
  if (vehicleTypeId) {
    return (await q.query(
      `SELECT ${TRIP_COLS} FROM trips WHERE ${where} AND vehicle_type_id = $1
       ORDER BY id DESC LIMIT $2 OFFSET $3`,
      [vehicleTypeId, limit, offset]
    )).rows;
  }
  return (await q.query(
    `SELECT ${TRIP_COLS} FROM trips WHERE ${where} ORDER BY id DESC LIMIT $1 OFFSET $2`,
    [limit, offset]
  )).rows;
}

async function listAll(q, { limit, offset }) {
  return (await q.query(`SELECT ${TRIP_COLS} FROM trips ORDER BY id DESC LIMIT $1 OFFSET $2`, [limit, offset])).rows;
}

async function countAll(q) {
  return count(await q.query("SELECT COUNT(*) AS n FROM trips"));
}

// THE lost-update guard: exactly one of two concurrent accepts wins.
async function acceptAtomic(q, tripId, driverId, matchedAt) {
  return (await q.query(
    `UPDATE trips SET driver_id = $1, status = 'matched', matched_at = $2
     WHERE id = $3 AND status = 'requested' AND ride_type = 'instant' AND driver_id IS NULL`,
    [driverId, matchedAt, tripId]
  )).rowCount;
}

// Bid-accept sibling: exactly one accept flips a 'bidding' trip to 'matched' with the locked fare.
async function matchFromBidding(q, tripId, driverId, fareCents, matchedAt) {
  return (await q.query(
    `UPDATE trips SET driver_id = $1, status = 'matched', fare_cents = $2, matched_at = $3
     WHERE id = $4 AND status = 'bidding' AND driver_id IS NULL`,
    [driverId, fareCents, matchedAt, tripId]
  )).rowCount;
}

async function dispatchScheduledAtomic(q, tripId) {
  return (await q.query(
    "UPDATE trips SET status = 'requested' WHERE id = $1 AND status = 'scheduled'",
    [tripId]
  )).rowCount;
}

async function listDueScheduled(q, nowIso, limit = 100) {
  return (await q.query(
    `SELECT ${TRIP_COLS} FROM trips WHERE status = 'scheduled' AND scheduled_at <= $1
     ORDER BY id ASC LIMIT $2`,
    [nowIso, limit]
  )).rows;
}

async function startAtomic(q, tripId, driverId) {
  return (await q.query(
    "UPDATE trips SET status = 'enroute' WHERE id = $1 AND driver_id = $2 AND status = 'matched'",
    [tripId, driverId]
  )).rowCount;
}

async function completeAtomic(q, tripId, driverId, fareCents, completedAt) {
  return (await q.query(
    `UPDATE trips SET status = 'completed', fare_cents = $1, completed_at = $2
     WHERE id = $3 AND driver_id = $4 AND status = 'enroute'`,
    [fareCents, completedAt, tripId, driverId]
  )).rowCount;
}

async function cancelByRiderAtomic(q, tripId, riderId, cancelledAt, reasonCode) {
  return (await q.query(
    `UPDATE trips SET status = 'cancelled', cancelled_by = 'rider', cancel_reason_code = $1, cancelled_at = $2
     WHERE id = $3 AND rider_id = $4 AND status IN ('scheduled', 'bidding', 'requested', 'matched')`,
    [reasonCode ?? null, cancelledAt, tripId, riderId]
  )).rowCount;
}

async function cancelByDriverAtomic(q, tripId, driverId, cancelledAt, reasonCode) {
  return (await q.query(
    `UPDATE trips SET status = 'cancelled', cancelled_by = 'driver', cancel_reason_code = $1, cancelled_at = $2
     WHERE id = $3 AND driver_id = $4 AND status IN ('matched', 'enroute')`,
    [reasonCode ?? null, cancelledAt, tripId, driverId]
  )).rowCount;
}

// trip_events: the lifecycle log, written in the same transaction as each state change.
async function insertEvent(q, tripId, type, payload) {
  await q.query(
    "INSERT INTO trip_events (trip_id, type, payload_json, created_at) VALUES ($1, $2, $3, $4)",
    [tripId, type, JSON.stringify(payload), new Date().toISOString()]
  );
}

async function listEvents(q, tripId) {
  return (await q.query(
    "SELECT id, trip_id, type, payload_json, created_at FROM trip_events WHERE trip_id = $1 ORDER BY id",
    [tripId]
  )).rows;
}

async function findCancellationReason(q, slug) {
  return one(await q.query("SELECT * FROM cancellation_reasons WHERE slug = $1", [slug]));
}

async function listCancellationReasons(q, role) {
  if (role) {
    return (await q.query(
      "SELECT * FROM cancellation_reasons WHERE active = 1 AND applies_to IN ($1, 'both') ORDER BY id",
      [role]
    )).rows;
  }
  return (await q.query("SELECT * FROM cancellation_reasons WHERE active = 1 ORDER BY id")).rows;
}

// ---- bids -----------------------------------------------------------------------------------

const BID_COLS = "id, trip_id, driver_id, amount_cents, note, status, created_at";

async function insertBid(q, { tripId, driverId, amountCents, note }) {
  const r = await q.query(
    `INSERT INTO bids (trip_id, driver_id, amount_cents, note, created_at)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [tripId, driverId, amountCents, note ?? null, new Date().toISOString()]
  );
  return one(r).id;
}

// Area D race fix: read the trip for placeBid and hold a SHARE lock on its row until our
// transaction ends. A bid accept UPDATEs this row, so it waits for our insert (and then rejects our
// bid with the other losers), or we wait for it (and then see the trip is no longer bidding).
// SHARE, not UPDATE: many drivers can still bid on the same trip at the same time.
async function findTripForBidLocked(q, tripId) {
  return one(await q.query("SELECT id, status, max_fare_cents FROM trips WHERE id = $1 FOR SHARE", [tripId]));
}

async function findBidById(q, id) {
  return one(await q.query(`SELECT ${BID_COLS} FROM bids WHERE id = $1`, [id]));
}

async function listBidsForTrip(q, tripId) {
  return (await q.query(`SELECT ${BID_COLS} FROM bids WHERE trip_id = $1 ORDER BY id ASC`, [tripId])).rows;
}

async function listBidsForDriver(q, driverId, { limit, offset }) {
  return (await q.query(
    `SELECT b.id, b.trip_id, b.driver_id, b.amount_cents, b.note, b.status, b.created_at,
            t.status AS trip_status, t.ride_type AS trip_ride_type
     FROM bids b JOIN trips t ON t.id = b.trip_id
     WHERE b.driver_id = $1 ORDER BY b.id DESC LIMIT $2 OFFSET $3`,
    [driverId, limit, offset]
  )).rows;
}

async function countBidsForDriver(q, driverId) {
  return count(await q.query("SELECT COUNT(*) AS n FROM bids WHERE driver_id = $1", [driverId]));
}

async function acceptBidAtomic(q, bidId, tripId) {
  return (await q.query(
    "UPDATE bids SET status = 'accepted' WHERE id = $1 AND trip_id = $2 AND status = 'pending'",
    [bidId, tripId]
  )).rowCount;
}

async function listOtherPendingDrivers(q, tripId, exceptBidId) {
  return (await q.query(
    "SELECT driver_id FROM bids WHERE trip_id = $1 AND id <> $2 AND status = 'pending'",
    [tripId, exceptBidId]
  )).rows.map((r) => r.driver_id);
}

async function rejectOtherBids(q, tripId, exceptBidId) {
  return (await q.query(
    "UPDATE bids SET status = 'rejected' WHERE trip_id = $1 AND id <> $2 AND status = 'pending'",
    [tripId, exceptBidId]
  )).rowCount;
}

async function withdrawBidAtomic(q, bidId, driverId) {
  return (await q.query(
    "UPDATE bids SET status = 'withdrawn' WHERE id = $1 AND driver_id = $2 AND status = 'pending'",
    [bidId, driverId]
  )).rowCount;
}

// ---- idempotency keys -----------------------------------------------------------------------

async function findIdempotencyKey(q, key) {
  return one(await q.query("SELECT * FROM idempotency_keys WHERE key = $1", [key]));
}

async function saveIdempotencyKey(q, key, endpoint, statusCode, body) {
  await q.query(
    `INSERT INTO idempotency_keys (key, endpoint, response_json, status_code, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [key, endpoint, JSON.stringify(body), statusCode, new Date().toISOString()]
  );
}
// ---- completion sagas -----------------------------------------------------------------------

const SAGA_COLS = `trip_id, rider_id, driver_id, fare_cents, state, settlement_json, attempts,
  last_error, created_at, updated_at`;

// First caller wins; a second concurrent completion finds the same row.
async function insertSaga(q, { tripId, riderId, driverId, fareCents, now }) {
  await q.query(
    `INSERT INTO completion_sagas (trip_id, rider_id, driver_id, fare_cents, state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'started', $5, $5)
     ON CONFLICT (trip_id) DO NOTHING`,
    [tripId, riderId, driverId, fareCents, now]
  );
}

async function findSaga(q, tripId) {
  return one(await q.query(`SELECT ${SAGA_COLS} FROM completion_sagas WHERE trip_id = $1`, [tripId]));
}

// The saga's guard, same shape as acceptAtomic: move only from the state we expect.
// Two runners on one saga -> exactly one moves it (rowCount 1), the other gets 0.
async function moveSaga(q, tripId, from, to, { settlementJson } = {}) {
  return (await q.query(
    `UPDATE completion_sagas
     SET state = $1, settlement_json = COALESCE($2, settlement_json), last_error = NULL, updated_at = $3
     WHERE trip_id = $4 AND state = $5`,
    [to, settlementJson ?? null, new Date().toISOString(), tripId, from]
  )).rowCount;
}

async function recordSagaError(q, tripId, message) {
  await q.query(
    `UPDATE completion_sagas SET attempts = attempts + 1, last_error = $1, updated_at = $2
     WHERE trip_id = $3`,
    [message, new Date().toISOString(), tripId]
  );
}

// Sagas left mid-way: not finished, untouched for a while, not given up on.
async function listStuckSagas(q, olderThanIso, maxAttempts, limit = 50) {
  return (await q.query(
    `SELECT ${SAGA_COLS} FROM completion_sagas
     WHERE state IN ('started', 'settled', 'compensating') AND updated_at < $1 AND attempts < $2
     ORDER BY updated_at ASC LIMIT $3`,
    [olderThanIso, maxAttempts, limit]
  )).rows;
}
// ---- outbox (Area C step 2) -----------------------------------------------------------------

// MUST be called with the transaction client of the state change it describes.
async function insertOutbox(q, tripId, type, payload) {
  await q.query(
    `INSERT INTO outbox (event_id, type, trip_id, payload_json, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), type, tripId, JSON.stringify(payload), new Date().toISOString()]
  );
}

async function listUnpublished(q, limit = 50) {
  return (await q.query(
    `SELECT id, event_id, type, trip_id, payload_json, created_at FROM outbox
     WHERE published_at IS NULL ORDER BY id ASC LIMIT $1`,
    [limit]
  )).rows;
}

async function markPublished(q, id, at) {
  await q.query("UPDATE outbox SET published_at = $1 WHERE id = $2 AND published_at IS NULL", [at, id]);
}

async function recordPublishError(q, id, message) {
  await q.query("UPDATE outbox SET attempts = attempts + 1, last_error = $1 WHERE id = $2", [message, id]);
}

module.exports = {
  findTripForBidLocked,
  insertTrip, findById, listForRider, countForRider, listForDriver, countForDriver, listAvailable,
  listAll, countAll, acceptAtomic, matchFromBidding, dispatchScheduledAtomic, listDueScheduled,
  startAtomic, completeAtomic, cancelByRiderAtomic, cancelByDriverAtomic, insertEvent, listEvents,
  findCancellationReason, listCancellationReasons, insertBid, findBidById, listBidsForTrip, listBidsForDriver,
  countBidsForDriver, acceptBidAtomic, listOtherPendingDrivers, rejectOtherBids, withdrawBidAtomic,
  findIdempotencyKey, saveIdempotencyKey,insertSaga, findSaga, moveSaga, recordSagaError, listStuckSagas,
  insertOutbox, listUnpublished, markPublished, recordPublishError,
};
