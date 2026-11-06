// SQL only. The bid-accept race is enforced here the same way the trip-accept race is: single
// conditional UPDATEs whose WHERE clause is the precondition, so exactly one of N concurrent
// operations matches a row.
"use strict";

const { getDb } = require("../../db");

function insertBid({ tripId, driverId, amountCents, note }) {
  const info = getDb()
    .prepare(
      `INSERT INTO bids (trip_id, driver_id, amount_cents, note)
       VALUES (?, ?, ?, ?)`
    )
    .run(tripId, driverId, amountCents, note ?? null);
  return info.lastInsertRowid;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM bids WHERE id = ?").get(id);
}

function findByTripAndDriver(tripId, driverId) {
  return getDb()
    .prepare("SELECT * FROM bids WHERE trip_id = ? AND driver_id = ?")
    .get(tripId, driverId);
}

function listForTrip(tripId) {
  return getDb().prepare("SELECT * FROM bids WHERE trip_id = ? ORDER BY id ASC").all(tripId);
}

function listForDriver(driverId, { limit, offset }) {
  return getDb()
    .prepare(
      `SELECT b.*, t.status AS trip_status, t.ride_type AS trip_ride_type
       FROM bids b JOIN trips t ON t.id = b.trip_id
       WHERE b.driver_id = ?
       ORDER BY b.id DESC LIMIT ? OFFSET ?`
    )
    .all(driverId, limit, offset);
}

function countForDriver(driverId) {
  return getDb().prepare("SELECT COUNT(*) AS n FROM bids WHERE driver_id = ?").get(driverId).n;
}

// Claim the bid: exactly one accept flips a still-pending bid to 'accepted'. 0 rows means the bid
// was withdrawn or already resolved — the caller treats that as losing the race.
function acceptBidAtomic(bidId, tripId) {
  return getDb()
    .prepare(
      "UPDATE bids SET status = 'accepted' WHERE id = ? AND trip_id = ? AND status = 'pending'"
    )
    .run(bidId, tripId).changes;
}

// The driver_ids that still had pending bids when the winner was chosen — read BEFORE rejecting so
// the relay can notify the losers.
function listOtherPendingDrivers(tripId, exceptBidId) {
  return getDb()
    .prepare(
      "SELECT driver_id FROM bids WHERE trip_id = ? AND id != ? AND status = 'pending'"
    )
    .all(tripId, exceptBidId)
    .map((r) => r.driver_id);
}

function rejectOtherBids(tripId, exceptBidId) {
  return getDb()
    .prepare(
      "UPDATE bids SET status = 'rejected' WHERE trip_id = ? AND id != ? AND status = 'pending'"
    )
    .run(tripId, exceptBidId).changes;
}

// Withdraw: exactly one of {accept, withdraw} on the same bid can match the pending row.
function withdrawBidAtomic(bidId, driverId) {
  return getDb()
    .prepare(
      "UPDATE bids SET status = 'withdrawn' WHERE id = ? AND driver_id = ? AND status = 'pending'"
    )
    .run(bidId, driverId).changes;
}

module.exports = {
  insertBid,
  findById,
  findByTripAndDriver,
  listForTrip,
  listForDriver,
  countForDriver,
  acceptBidAtomic,
  listOtherPendingDrivers,
  rejectOtherBids,
  withdrawBidAtomic,
};
