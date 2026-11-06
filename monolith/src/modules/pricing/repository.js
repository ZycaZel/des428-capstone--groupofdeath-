// SQL only. Zones are tiny and read-heavy, so no caching layer here — better-sqlite3 prepared
// statements are already fast enough that a cache would just be complexity with no payoff.
"use strict";

const { getDb } = require("../../db");

function findZoneByName(name) {
  return getDb().prepare("SELECT * FROM zones WHERE name = ?").get(name);
}

function findZoneById(id) {
  return getDb().prepare("SELECT * FROM zones WHERE id = ?").get(id);
}

function listZones() {
  return getDb().prepare("SELECT * FROM zones ORDER BY id").all();
}

module.exports = { findZoneByName, findZoneById, listZones };
