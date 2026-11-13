// SQL only. No business logic, no HTTP concerns — every function here takes plain values and
// returns plain rows/ids.
"use strict";

const { getDb } = require("../../db");

function insertRider({ email, passwordHash, name, phone }) {
  const info = getDb()
    .prepare("INSERT INTO riders (email, password_hash, name, phone) VALUES (?, ?, ?, ?)")
    .run(email, passwordHash, name, phone ?? null);
  return info.lastInsertRowid;
}

function findByEmail(email) {
  return getDb().prepare("SELECT * FROM riders WHERE email = ?").get(email);
}

function findById(id) {
  return getDb().prepare("SELECT * FROM riders WHERE id = ?").get(id);
}

// The rider's rolling reputation, recomputed by the relay from driver->rider reviews.
function updateRatingAggregate(id, ratingAvg, ratingCount) {
  return getDb()
    .prepare("UPDATE riders SET rating_avg = ?, rating_count = ? WHERE id = ?")
    .run(ratingAvg, ratingCount, id).changes;
}

function insertAddress(riderId, { label, address, lat, lng }) {
  const info = getDb()
    .prepare(
      "INSERT INTO rider_addresses (rider_id, label, address, lat, lng) VALUES (?, ?, ?, ?, ?)"
    )
    .run(riderId, label, address, lat, lng);
  return info.lastInsertRowid;
}

function findAddressById(id) {
  return getDb().prepare("SELECT * FROM rider_addresses WHERE id = ?").get(id);
}

function listAddresses(riderId) {
  return getDb()
    .prepare("SELECT * FROM rider_addresses WHERE rider_id = ? ORDER BY id")
    .all(riderId);
}

// Area B: undo a registration whose Keycloak account could not be created (compensating action).
function deleteById(id) {
  return getDb().prepare("DELETE FROM riders WHERE id = ?").run(id);
}

module.exports = {
  deleteById,
  insertRider,
  findByEmail,
  findById,
  updateRatingAggregate,
  insertAddress,
  findAddressById,
  listAddresses,
};
