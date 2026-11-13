// The Trips service's OWN database (PostgreSQL). It owns: trips, bids, trip_events,
// cancellation_reasons, idempotency_keys, completion_sagas. Nothing else reads or writes them.
// Timestamps are stored as ISO-8601 TEXT written by the app (not DB defaults), so the JSON this
// service returns is byte-for-byte the shape the monolith used to return.
// rider_id / driver_id are monolith ids and zone_id / vehicle_type_id are Pricing ids: plain
// integers, no foreign keys, because those rows live in other databases.
"use strict";

const { Pool } = require("pg");
const config = require("./config");

const pool = new Pool({ connectionString: config.databaseUrl });

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS trips (
     id                 SERIAL PRIMARY KEY,
     rider_id           INTEGER NOT NULL,
     driver_id          INTEGER,
     pickup_addr        TEXT NOT NULL,
     pickup_lat         DOUBLE PRECISION NOT NULL,
     pickup_lng         DOUBLE PRECISION NOT NULL,
     dropoff_addr       TEXT NOT NULL,
     dropoff_lat        DOUBLE PRECISION NOT NULL,
     dropoff_lng        DOUBLE PRECISION NOT NULL,
     zone_id            INTEGER NOT NULL,
     vehicle_type_id    INTEGER NOT NULL,
     ride_type          TEXT NOT NULL DEFAULT 'instant' CHECK (ride_type IN ('instant', 'bidding')),
     status             TEXT NOT NULL DEFAULT 'requested'
                          CHECK (status IN ('scheduled', 'bidding', 'requested', 'matched',
                                            'enroute', 'completed', 'cancelled')),
     distance_km        DOUBLE PRECISION NOT NULL,
     fare_cents         INTEGER,
     max_fare_cents     INTEGER,
     scheduled_at       TEXT,
     cancelled_by       TEXT CHECK (cancelled_by IN ('rider', 'driver')),
     cancel_reason_code TEXT,
     cancelled_at       TEXT,
     requested_at       TEXT NOT NULL,
     matched_at         TEXT,
     completed_at       TEXT
   )`,
  "CREATE INDEX IF NOT EXISTS idx_trips_rider_id ON trips(rider_id)",
  "CREATE INDEX IF NOT EXISTS idx_trips_driver_id ON trips(driver_id)",
  "CREATE INDEX IF NOT EXISTS idx_trips_status ON trips(status)",
  `CREATE TABLE IF NOT EXISTS bids (
     id           SERIAL PRIMARY KEY,
     trip_id      INTEGER NOT NULL REFERENCES trips(id),
     driver_id    INTEGER NOT NULL,
     amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
     note         TEXT,
     status       TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'accepted', 'rejected', 'withdrawn')),
     created_at   TEXT NOT NULL,
     UNIQUE (trip_id, driver_id)
   )`,
  "CREATE INDEX IF NOT EXISTS idx_bids_trip ON bids(trip_id)",
  "CREATE INDEX IF NOT EXISTS idx_bids_driver ON bids(driver_id)",
  `CREATE TABLE IF NOT EXISTS trip_events (
     id           SERIAL PRIMARY KEY,
     trip_id      INTEGER NOT NULL REFERENCES trips(id),
     type         TEXT NOT NULL,
     payload_json TEXT NOT NULL,
     created_at   TEXT NOT NULL
   )`,
  "CREATE INDEX IF NOT EXISTS idx_trip_events_trip_id ON trip_events(trip_id)",
  `CREATE TABLE IF NOT EXISTS cancellation_reasons (
     id         INTEGER PRIMARY KEY,
     slug       TEXT NOT NULL UNIQUE,
     label      TEXT NOT NULL,
     applies_to TEXT NOT NULL CHECK (applies_to IN ('rider', 'driver', 'both')),
     phase      TEXT NOT NULL CHECK (phase IN ('before_start', 'after_start', 'any')),
     active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
   )`,
  // One-row-per-fact settings table. Used to remember that trip ids were primed (see primeTripIds).
  `CREATE TABLE IF NOT EXISTS service_meta (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
     key           TEXT PRIMARY KEY,
     endpoint      TEXT NOT NULL,
     response_json TEXT NOT NULL,
     status_code   INTEGER NOT NULL,
     created_at    TEXT NOT NULL
   )`,
     // One row per trip completion: the saga's own state, so a crash or a down service never leaves
  // a rider charged for a trip that is not completed (or refunded). Moves only forward, one
  // conditional UPDATE per step (see repository.moveSaga).
  `CREATE TABLE IF NOT EXISTS completion_sagas (
     trip_id         INTEGER PRIMARY KEY REFERENCES trips(id),
     rider_id        INTEGER NOT NULL,
     driver_id       INTEGER NOT NULL,
     fare_cents      INTEGER NOT NULL,
     state           TEXT NOT NULL
                       CHECK (state IN ('started', 'settled', 'completed', 'compensating', 'refunded')),
     settlement_json TEXT,
     attempts        INTEGER NOT NULL DEFAULT 0,
     last_error      TEXT,
     created_at      TEXT NOT NULL,
     updated_at      TEXT NOT NULL
   )`,
    "CREATE INDEX IF NOT EXISTS idx_completion_sagas_state ON completion_sagas(state)",
  // Area C step 2: the transactional outbox. Integration events for OTHER services are written
  // here in the same transaction as the state change; src/relay.js publishes them to RabbitMQ.
  // (trip_events stays this service's own lifecycle log.)
  `CREATE TABLE IF NOT EXISTS outbox (
     id           SERIAL PRIMARY KEY,
     event_id     TEXT NOT NULL UNIQUE,
     type         TEXT NOT NULL,
     trip_id      INTEGER NOT NULL REFERENCES trips(id),
     payload_json TEXT NOT NULL,
     created_at   TEXT NOT NULL,
     published_at TEXT,
     attempts     INTEGER NOT NULL DEFAULT 0,
     last_error   TEXT
   )`,
  "CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox(id) WHERE published_at IS NULL",
];

// Same rows as the monolith's seed (src/db/seed.js CANCELLATION_REASONS), fixed ids.
const CANCELLATION_REASONS = [
  [1, "changed_mind", "Changed my mind", "rider", "before_start"],
  [2, "driver_too_far", "Driver too far away", "rider", "before_start"],
  [3, "long_wait", "Waited too long", "rider", "before_start"],
  [4, "rider_no_show", "Rider did not show up", "driver", "after_start"],
  [5, "vehicle_issue", "Vehicle problem", "driver", "any"],
];

async function migrateAndSeed() {
  for (const sql of SCHEMA) await pool.query(sql);
  for (const r of CANCELLATION_REASONS) {
    await pool.query(
      `INSERT INTO cancellation_reasons (id, slug, label, applies_to, phase)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
      r
    );
  }
  await primeTripIds();
}

// The first trip on a brand-new database is 7001 (deterministic, like the monolith).
// This happens ONCE per database and is never rewound: other services keep trip ids (payments,
// ratings in the monolith), so reusing an id would attach old money to a new trip.
async function primeTripIds() {
  const { rows } = await pool.query("SELECT value FROM service_meta WHERE key = 'trip_ids_primed'");
  if (rows.length === 0) {
    await pool.query("SELECT setval(pg_get_serial_sequence('trips', 'id'), $1, true)", [config.firstTripId - 1]);
    await pool.query("INSERT INTO service_meta (key, value) VALUES ('trip_ids_primed', 'yes')");
  }
}

// Run fn(client) inside BEGIN ... COMMIT on ONE connection; ROLLBACK if it throws.
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* connection already broken; the original error matters more */
    }
    throw err;
  } finally {
    client.release();
  }
}

// Test-only: empty the tables (guarded by ENABLE_TEST_RESET). Ids are NOT rewound (see above).
async function resetForTests() {
  await pool.query("DELETE FROM idempotency_keys");
  await pool.query("DELETE FROM trip_events");
  await pool.query("DELETE FROM bids");
  await pool.query("DELETE FROM completion_sagas");
  await pool.query("DELETE FROM outbox");
  await pool.query("DELETE FROM trips");
}

async function ping() {
  await pool.query("SELECT 1");
}

module.exports = { pool, migrateAndSeed, withTransaction, resetForTests, ping };
