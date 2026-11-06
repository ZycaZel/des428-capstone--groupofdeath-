-- Bangkok Ride schema. Reseeded on every boot (DROP + CREATE + seed), so the shape here is the
-- single source of truth for the monolith's persistent state — the original six bounded contexts
-- sharing one SQLite file, now enriched with wallet, bidding, onboarding/approval, two-way
-- reviews, a working outbox, and notifications. That sharing is deliberate: it is the thing a
-- later course week extracts away from, one context at a time.
--
-- Two event tables, on purpose:
--   * trip_events  — the UNTOUCHED outbox precursor. Every trip state change still writes here in
--                    its own transaction; nothing publishes these rows anywhere. A later week
--                    converts this into a real outbox.
--   * events       — the WORKING outbox. Every NEW async concern (review-aggregate recompute,
--                    bid-accept fan-out, scheduled dispatch, wallet/payment notifications) writes
--                    a row here in the SAME transaction as its state change; src/relay is the sole
--                    consumer, claiming rows via processed_at.
-- The repo then shows the precursor and a working outbox side by side — the exact delta the
-- migration week teaches.

-- This file is a full RESET (DROP + CREATE), reapplied on every boot. With foreign_keys ON, a
-- DROP TABLE does an implicit DELETE of the table's rows first, which fails if a still-existing
-- child table has rows referencing them — so on a reboot against a PERSISTENT db (not the
-- in-memory test db, which is always fresh) the drop order would have to be perfect. Disabling FK
-- enforcement for the duration of the reset makes it order-independent and robust; it is turned
-- back ON at the end, before seed() and all runtime DML run under enforcement.
PRAGMA foreign_keys = OFF;

-- Drop children before parents. New tables first, then the original set unchanged.
DROP TABLE IF EXISTS notifications;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS driver_documents;
DROP TABLE IF EXISTS documents;
DROP TABLE IF EXISTS withdrawals;
DROP TABLE IF EXISTS wallet_ledger;
DROP TABLE IF EXISTS bids;
DROP TABLE IF EXISTS cancellation_reasons;
DROP TABLE IF EXISTS admins;
DROP TABLE IF EXISTS vehicle_types;

DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS trip_events;
DROP TABLE IF EXISTS ratings;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS trips;
DROP TABLE IF EXISTS rider_addresses;
DROP TABLE IF EXISTS zones;
DROP TABLE IF EXISTS drivers;
DROP TABLE IF EXISTS riders;

-- ---------------------------------------------------------------------------------------------
-- Accounts. Riders are now rated by drivers too (two-way reviews), so they carry a rating
-- aggregate that the relay recomputes — eventually consistent, unlike the trip lifecycle.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE riders (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  phone         TEXT,
  rating_avg    REAL NOT NULL DEFAULT 0,
  rating_count  INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE rider_addresses (
  id        INTEGER PRIMARY KEY,
  rider_id  INTEGER NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  label     TEXT NOT NULL,
  address   TEXT NOT NULL,
  lat       REAL NOT NULL,
  lng       REAL NOT NULL
);
CREATE INDEX idx_rider_addresses_rider_id ON rider_addresses(rider_id);

-- ---------------------------------------------------------------------------------------------
-- Admins — a third role. Seeded, never registerable through the API.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE admins (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ---------------------------------------------------------------------------------------------
-- Vehicle types — the fare-multiplier catalog a rider chooses from.
-- ---------------------------------------------------------------------------------------------
-- MOVED to the Pricing service (services/pricing, its own Postgres). This database no longer has
-- a vehicle_types table; drivers.vehicle_type_id and trips.vehicle_type_id hold Pricing's ids.

-- ---------------------------------------------------------------------------------------------
-- Drivers. Now carry a vehicle class and an O(1) approval gate. `approval_status` is the
-- effective authorization flag (403 on accept/bid); `driver_documents` are the evidence the admin
-- reviews. Approving sets the flag.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE drivers (
  id              INTEGER PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE,
  password_hash   TEXT NOT NULL,
  name            TEXT NOT NULL,
  vehicle_plate   TEXT NOT NULL,
  vehicle_model   TEXT NOT NULL,
  vehicle_type_id INTEGER,                        -- Pricing service id (no FK: other database)
  approval_status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  status          TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('offline', 'online')),
  lat             REAL,
  lng             REAL,
  rating_avg      REAL NOT NULL DEFAULT 0,
  rating_count    INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_drivers_status ON drivers(status);
CREATE INDEX idx_drivers_approval ON drivers(approval_status);

-- ---------------------------------------------------------------------------------------------
-- Pricing zones — no longer stored here.
-- ---------------------------------------------------------------------------------------------
-- MOVED to the Pricing service. trips.zone_id holds Pricing's zone id.

-- trips: MOVED to the Trips service (services/trips, its own Postgres). 

-- ---------------------------------------------------------------------------------------------
-- Payments — simulated provider, no real gateway.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE payments (
  id            INTEGER PRIMARY KEY,
  trip_id       INTEGER NOT NULL,                 -- Trips service id (no FK: other database)
  rider_id      INTEGER NOT NULL REFERENCES riders(id),
  amount_cents  INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'charged', 'refunded')),
  provider_ref  TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_payments_trip_id ON payments(trip_id);

-- ---------------------------------------------------------------------------------------------
-- Ratings — now two-way. One row per (trip, reviewer_role): a rider reviews the driver, and the
-- driver reviews the rider. `stars` is the rating the reviewer gave the OTHER party. The
-- per-party aggregates on riders/drivers are recomputed by the relay (eventually consistent),
-- NOT inline — the deliberate contrast to the transactionally-consistent trip completion.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ratings (
  id            INTEGER PRIMARY KEY,
  trip_id       INTEGER NOT NULL,                 -- Trips service id (no FK: other database)
  rider_id      INTEGER NOT NULL REFERENCES riders(id),
  driver_id     INTEGER NOT NULL REFERENCES drivers(id),
  reviewer_role TEXT NOT NULL DEFAULT 'rider' CHECK (reviewer_role IN ('rider', 'driver')),
  stars         INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment       TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (trip_id, reviewer_role)
);
CREATE INDEX idx_ratings_driver_id ON ratings(driver_id);
CREATE INDEX idx_ratings_rider_id ON ratings(rider_id);

-- ---------------------------------------------------------------------------------------------
-- Wallet ledger — THE append-only source of truth for money. Balance = SUM(±amount_cents).
-- `balance_after` is an O(1) running-balance cache written in the SAME INSERT; there is NO mutable
-- balance column anywhere, which is precisely the dual-write hazard this design kills. A test
-- proves last(balance_after) == SUM(±amount_cents).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE wallet_ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  account_type  TEXT NOT NULL CHECK (account_type IN ('rider', 'driver')),
  account_id    INTEGER NOT NULL,
  direction     TEXT NOT NULL CHECK (direction IN ('credit', 'debit')),
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  reason        TEXT NOT NULL CHECK (reason IN
                  ('topup', 'trip_earning', 'trip_refund', 'withdrawal',
                   'withdrawal_reversal', 'adjustment')),
  ref_type      TEXT,                  -- 'trip' | 'withdrawal' | 'topup'
  ref_id        INTEGER,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_wallet_ledger_account ON wallet_ledger(account_type, account_id, id);

-- bids: MOVED to the Trips service (services/trips, its own Postgres). 

-- ---------------------------------------------------------------------------------------------
-- Withdrawals — a driver cashing out earnings. The hold (a ledger debit) is placed at request
-- time; admin approve leaves the hold, admin reject appends a compensating reversal credit.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE withdrawals (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_id       INTEGER NOT NULL REFERENCES drivers(id),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'rejected')),
  ledger_debit_id INTEGER REFERENCES wallet_ledger(id),  -- the hold placed at request time
  decided_at      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_withdrawals_driver ON withdrawals(driver_id);
CREATE INDEX idx_withdrawals_status ON withdrawals(status);

-- ---------------------------------------------------------------------------------------------
-- Documents — the catalog of required onboarding document types.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE documents (
  id          INTEGER PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  is_required INTEGER NOT NULL DEFAULT 1 CHECK (is_required IN (0, 1))
);

-- ---------------------------------------------------------------------------------------------
-- Driver documents — the evidence an admin reviews. `reference` is a simulated "upload"
-- (a filename or license number); no bytes are stored.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE driver_documents (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_id   INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  reference   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by INTEGER REFERENCES admins(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (driver_id, document_id)
);
CREATE INDEX idx_driver_documents_driver ON driver_documents(driver_id);

-- cancellation_reasons: MOVED to the Trips service (services/trips, its own Postgres). 

-- ---------------------------------------------------------------------------------------------
-- events — THE working outbox (distinct from trip_events). Every NEW async concern writes a row
-- here in the SAME transaction as its state change; the relay is the sole consumer, claiming rows
-- by stamping processed_at exactly once.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  type           TEXT NOT NULL,          -- review.created | bid.accepted | trip.dispatched | ...
  aggregate_type TEXT NOT NULL,          -- 'trip' | 'bid' | 'withdrawal'
  aggregate_id   INTEGER NOT NULL,
  payload_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  processed_at   TEXT
);
CREATE INDEX idx_events_unprocessed ON events(processed_at) WHERE processed_at IS NULL;

-- ---------------------------------------------------------------------------------------------
-- Notifications — the relay's user-facing output.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE notifications (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_role TEXT NOT NULL CHECK (recipient_role IN ('rider', 'driver', 'admin')),
  recipient_id   INTEGER NOT NULL,
  type           TEXT NOT NULL,
  title          TEXT NOT NULL,
  body           TEXT NOT NULL,
  trip_id        INTEGER,
  read_at        TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_notifications_recipient ON notifications(recipient_role, recipient_id);

-- trip_events: MOVED to the Trips service (services/trips, its own Postgres). 

-- ---------------------------------------------------------------------------------------------
-- Idempotency — a repeated Idempotency-Key on the same endpoint replays the stored response
-- instead of repeating the side effect.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE idempotency_keys (
  key            TEXT PRIMARY KEY,
  endpoint       TEXT NOT NULL,
  response_json  TEXT NOT NULL,
  status_code    INTEGER NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Reset complete — re-enable foreign-key enforcement for seed() and all runtime DML.
PRAGMA foreign_keys = ON;
