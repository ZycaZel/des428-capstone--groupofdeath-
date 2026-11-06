// The Pricing service's OWN database (PostgreSQL). Nothing else reads or writes these tables:
// the monolith now asks this service over HTTP instead.
//
// On every boot: create the two tables if missing, then seed them. Ids are FIXED, because the
// monolith stores zone_id and vehicle_type_id on its trips and drivers rows. Those ids are part
// of the contract between the two services, so they must never be renumbered.
"use strict";

const { Pool } = require("pg");

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Same rows, same order, same ids as the monolith's old seed (src/db/seed.js).
const ZONES = [
  { id: 1, name: "Suvarnabhumi Airport", surge: 1.8 },
  { id: 2, name: "Sukhumvit", surge: 1.0 },
  { id: 3, name: "Silom", surge: 1.0 },
  { id: 4, name: "Bangkok Metro", surge: 1.0 },
];

const VEHICLE_TYPES = [
  { id: 1, slug: "economy", name: "Economy", multiplier: 1.0, seats: 4, sort: 1 },
  { id: 2, slug: "premium", name: "Premium", multiplier: 1.6, seats: 4, sort: 2 },
  { id: 3, slug: "xl", name: "XL", multiplier: 2.0, seats: 6, sort: 3 },
];

async function migrateAndSeed() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS zones (
      id               INTEGER PRIMARY KEY,
      name             TEXT NOT NULL UNIQUE,
      surge_multiplier REAL NOT NULL DEFAULT 1.0
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vehicle_types (
      id              INTEGER PRIMARY KEY,
      slug            TEXT NOT NULL UNIQUE,
      name            TEXT NOT NULL,
      fare_multiplier REAL NOT NULL DEFAULT 1.0 CHECK (fare_multiplier > 0),
      max_seats       INTEGER NOT NULL DEFAULT 4,
      sort_order      INTEGER NOT NULL DEFAULT 0
    )`);
  for (const z of ZONES) {
    await pool.query(
      "INSERT INTO zones (id, name, surge_multiplier) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      [z.id, z.name, z.surge]
    );
  }
  for (const v of VEHICLE_TYPES) {
    await pool.query(
      `INSERT INTO vehicle_types (id, slug, name, fare_multiplier, max_seats, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [v.id, v.slug, v.name, v.multiplier, v.seats, v.sort]
    );
  }
}

// Postgres REAL comes back as a JS number already; INTEGER too. Rows are plain objects.
async function listZones() {
  const { rows } = await pool.query("SELECT id, name, surge_multiplier FROM zones ORDER BY id");
  return rows;
}

async function findZoneById(id) {
  const { rows } = await pool.query("SELECT id, name, surge_multiplier FROM zones WHERE id = $1", [id]);
  return rows[0];
}

async function findZoneByName(name) {
  const { rows } = await pool.query("SELECT id, name, surge_multiplier FROM zones WHERE name = $1", [name]);
  return rows[0];
}

async function listVehicleTypes() {
  const { rows } = await pool.query(
    "SELECT id, slug, name, fare_multiplier, max_seats, sort_order FROM vehicle_types ORDER BY sort_order, id"
  );
  return rows;
}

async function findVehicleTypeBySlug(slug) {
  const { rows } = await pool.query(
    "SELECT id, slug, name, fare_multiplier, max_seats, sort_order FROM vehicle_types WHERE slug = $1",
    [slug]
  );
  return rows[0];
}

async function findVehicleTypeById(id) {
  const { rows } = await pool.query(
    "SELECT id, slug, name, fare_multiplier, max_seats, sort_order FROM vehicle_types WHERE id = $1",
    [id]
  );
  return rows[0];
}

async function ping() {
  await pool.query("SELECT 1");
}

module.exports = {
  pool,
  migrateAndSeed,
  listZones,
  findZoneById,
  findZoneByName,
  listVehicleTypes,
  findVehicleTypeBySlug,
  findVehicleTypeById,
  ping,
};
