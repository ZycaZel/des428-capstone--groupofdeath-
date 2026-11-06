// SQL only. Ratings are two-way: one row per (trip, reviewer_role). A rider->driver review has
// reviewer_role='rider'; a driver->rider review has reviewer_role='driver'. `stars` is always the
// rating the reviewer gave the OTHER party, so a driver's reputation is AVG(stars) over the rows
// that reviewed THEM (reviewer_role='rider'), and a rider's is the mirror.
"use strict";

const { getDb } = require("../../db");

function insertRating({ tripId, riderId, driverId, stars, comment, reviewerRole }) {
  const info = getDb()
    .prepare(
      `INSERT INTO ratings (trip_id, rider_id, driver_id, stars, comment, reviewer_role)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(tripId, riderId, driverId, stars, comment ?? null, reviewerRole);
  return info.lastInsertRowid;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM ratings WHERE id = ?").get(id);
}

function findByTripAndRole(tripId, reviewerRole) {
  return getDb()
    .prepare("SELECT * FROM ratings WHERE trip_id = ? AND reviewer_role = ?")
    .get(tripId, reviewerRole);
}

// Reviews OF a driver (written by riders).
function listForDriver(driverId, { limit, offset }) {
  return getDb()
    .prepare(
      `SELECT * FROM ratings
       WHERE driver_id = ? AND reviewer_role = 'rider'
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(driverId, limit, offset);
}

function countForDriver(driverId) {
  return getDb()
    .prepare("SELECT COUNT(*) AS n FROM ratings WHERE driver_id = ? AND reviewer_role = 'rider'")
    .get(driverId).n;
}

function aggregateForDriver(driverId) {
  return getDb()
    .prepare(
      `SELECT COALESCE(AVG(stars), 0) AS avg, COUNT(*) AS count
       FROM ratings WHERE driver_id = ? AND reviewer_role = 'rider'`
    )
    .get(driverId);
}

// Reviews OF a rider (written by drivers).
function listForRider(riderId, { limit, offset }) {
  return getDb()
    .prepare(
      `SELECT * FROM ratings
       WHERE rider_id = ? AND reviewer_role = 'driver'
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(riderId, limit, offset);
}

function countForRider(riderId) {
  return getDb()
    .prepare("SELECT COUNT(*) AS n FROM ratings WHERE rider_id = ? AND reviewer_role = 'driver'")
    .get(riderId).n;
}

function aggregateForRider(riderId) {
  return getDb()
    .prepare(
      `SELECT COALESCE(AVG(stars), 0) AS avg, COUNT(*) AS count
       FROM ratings WHERE rider_id = ? AND reviewer_role = 'driver'`
    )
    .get(riderId);
}

module.exports = {
  insertRating,
  findById,
  findByTripAndRole,
  listForDriver,
  countForDriver,
  aggregateForDriver,
  listForRider,
  countForRider,
  aggregateForRider,
};
