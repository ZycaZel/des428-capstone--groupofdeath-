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
CREATE TABLE vehicle_types (
  id              INTEGER PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,           -- 'economy' | 'premium' | 'xl'
  name            TEXT NOT NULL,
  fare_multiplier REAL NOT NULL DEFAULT 1.0 CHECK (fare_multiplier > 0),
  max_seats       INTEGER NOT NULL DEFAULT 4,
  sort_order      INTEGER NOT NULL DEFAULT 0
);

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
  vehicle_type_id INTEGER REFERENCES vehicle_types(id),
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
-- Pricing — zones carry only identity + surge here; geographic bounds are a small static table
-- in src/modules/pricing/zones.js (zone assignment is resolved in application code).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE zones (
  id                INTEGER PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  surge_multiplier  REAL NOT NULL DEFAULT 1.0
);

-- ---------------------------------------------------------------------------------------------
-- Trips — the core + the extraction seam. First id after a fresh seed is primed via
-- sqlite_sequence in seed.js so a freshly booted stack always hands out 7001 first.
--
-- One aggregate carries every ride flavour: instant (status 'requested'), bidding (status
-- 'bidding', a rider names a max fare and drivers bid under it), and scheduled (status
-- 'scheduled', dispatched to 'requested' when due). Accepting a bid flips a 'bidding' trip to the
-- normal 'matched' state and it re-joins the existing matched -> enroute -> completed lifecycle.
-- No parallel "ride_requests" table — one lifecycle, one seam.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE trips (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  rider_id           INTEGER NOT NULL REFERENCES riders(id),
  driver_id          INTEGER REFERENCES drivers(id),
  pickup_addr        TEXT NOT NULL,
  pickup_lat         REAL NOT NULL,
  pickup_lng         REAL NOT NULL,
  dropoff_addr       TEXT NOT NULL,
  dropoff_lat        REAL NOT NULL,
  dropoff_lng        REAL NOT NULL,
  zone_id            INTEGER NOT NULL REFERENCES zones(id),
  vehicle_type_id    INTEGER NOT NULL REFERENCES vehicle_types(id),
  ride_type          TEXT NOT NULL DEFAULT 'instant' CHECK (ride_type IN ('instant', 'bidding')),
  status             TEXT NOT NULL DEFAULT 'requested'
                       CHECK (status IN ('scheduled', 'bidding', 'requested', 'matched',
                                         'enroute', 'completed', 'cancelled')),
  distance_km        REAL NOT NULL,
  fare_cents         INTEGER,
  max_fare_cents     INTEGER,               -- set only when ride_type = 'bidding'
  scheduled_at       TEXT,                  -- ISO; set only for scheduled rides
  cancelled_by       TEXT CHECK (cancelled_by IN ('rider', 'driver')),
  cancel_reason_code TEXT,                  -- FK-by-value to cancellation_reasons.slug (nullable)
  cancelled_at       TEXT,
  requested_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  matched_at         TEXT,
  completed_at       TEXT
);
CREATE INDEX idx_trips_rider_id ON trips(rider_id);
CREATE INDEX idx_trips_driver_id ON trips(driver_id);
CREATE INDEX idx_trips_status ON trips(status);
CREATE INDEX idx_trips_ride_type ON trips(ride_type);
CREATE INDEX idx_trips_scheduled ON trips(scheduled_at) WHERE status = 'scheduled';

-- ---------------------------------------------------------------------------------------------
-- Payments — simulated provider, no real gateway.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE payments (
  id            INTEGER PRIMARY KEY,
  trip_id       INTEGER NOT NULL REFERENCES trips(id),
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
  trip_id       INTEGER NOT NULL REFERENCES trips(id),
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

-- ---------------------------------------------------------------------------------------------
-- Bids — a driver's offer on a 'bidding' trip. One live bid per driver per trip.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE bids (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id      INTEGER NOT NULL REFERENCES trips(id),
  driver_id    INTEGER NOT NULL REFERENCES drivers(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'accepted', 'rejected', 'withdrawn')),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (trip_id, driver_id)
);
CREATE INDEX idx_bids_trip ON bids(trip_id);
CREATE INDEX idx_bids_driver ON bids(driver_id);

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

-- ---------------------------------------------------------------------------------------------
-- Cancellation reasons — a small structured catalog, phase-checked at cancel time.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE cancellation_reasons (
  id         INTEGER PRIMARY KEY,
  slug       TEXT NOT NULL UNIQUE,
  label      TEXT NOT NULL,
  applies_to TEXT NOT NULL CHECK (applies_to IN ('rider', 'driver', 'both')),
  phase      TEXT NOT NULL CHECK (phase IN ('before_start', 'after_start', 'any')),
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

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

-- ---------------------------------------------------------------------------------------------
-- trip_events — the in-monolith domain-event log. The outbox precursor: every trip state change
-- writes its event here in the SAME transaction as the change. Nothing publishes these anywhere;
-- that is deliberately left for a later course week. UNTOUCHED — do not wire a relay onto it.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE trip_events (
  id            INTEGER PRIMARY KEY,
  trip_id       INTEGER NOT NULL REFERENCES trips(id),
  type          TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_trip_events_trip_id ON trip_events(trip_id);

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
