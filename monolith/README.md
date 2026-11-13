> **In this capstone repo** this monolith is no longer the whole system. **Pricing** (`services/pricing`)
> and **Trips + bidding + scheduled rides** (`services/trips`) have been extracted into their own
> services with their own databases, behind nginx (`gateway/nginx.conf`). Run everything from the
> repo root with `docker compose up --build`; this folder's own `docker-compose.yml` is the original,
> untouched single-container setup. The sections below describe the ORIGINAL monolith.

# Bangkok Ride

A production-grade ride-hailing **monolith**: Express + SQLite, six bounded contexts, one
process, one database file. This is the system a DES428 student inherits at the start of the
monolith-to-microservices unit, and the system they spend the rest of the course migrating away
from, one seam at a time. It is deliberately not a toy — the courseworks and the capstone are
only worth doing if the thing being extracted from is realistic: real auth, a real race condition,
a real transactional boundary, a real idempotency story.

## Now a self-contained platform

One Express process serves **three things at once**: a server-rendered **EJS UI** (rider, driver,
and admin journeys), the **JSON API**, and it owns the one **SQLite** file. There is no separate
frontend, no second service, no broker container — open `http://localhost:8080/` in a browser and
you are talking to the exact same process a `curl` hits. The browser authenticates with the *same*
JWT the API uses, carried in an httpOnly `ride_token` cookie; `authenticate` reads `Authorization:
Bearer` first and the cookie second, so API clients and every existing test are unaffected.

> **Migration note (Area B):** this process no longer signs tokens. Sign-in checks the stored password,
> then returns Keycloak tokens (RS256, 5-minute access token + `refresh_token`); the browser keeps them
> in the httpOnly `ride_token` and `ride_token_refresh` cookies and is refreshed transparently. Every
> request is verified against Keycloak's public keys, and `/internal/*` needs the Trips service's own
> token. See `docs/decisions/004-keycloak-identity.md`.

That single-process property is deliberate: it is the thing the migration unit later pulls apart.
The more the one process does — UI, API, money, reputation, an outbox relay — the more visible the
seams become.

## The bounded contexts

| Context | Owns | Where |
|---|---|---|
| **Accounts** | Riders: registration, login, profile, saved addresses, rider reputation | `src/modules/accounts` |
| **Drivers** | Driver registry: registration, login, online/offline, location, vehicle class, **approval gate**, onboarding documents, rating aggregate | `src/modules/drivers` |
| **Trips** | The core: request → match → enroute → completed / cancelled, plus **bidding** and **scheduled** rides | `src/modules/trips` |
| **Pricing** | Fare quoting: base + per-km + per-minute + zone surge × **vehicle multiplier** | `src/modules/pricing` |
| **Vehicles** | The vehicle-class catalog (economy / premium / xl) | `src/modules/vehicles` |
| **Bidding** | Bid-for-ride: drivers bid under a rider's cap; accepting a bid is a single-winner race | `src/modules/bidding` |
| **Payments** | Simulated charge on completion, refund on cancellation, simulated top-up gateway | `src/modules/payments` |
| **Wallet** | Append-only ledger; rider top-ups, driver earnings; balance is derived, never dual-written | `src/modules/wallet` |
| **Withdrawals** | Driver cash-out: a hold at request time, admin approve/reject with compensation | `src/modules/withdrawals` |
| **Ratings** | **Two-way** reviews (rider↔driver); aggregates recomputed by the relay | `src/modules/ratings` |
| **Notifications** | The relay's user-facing output | `src/modules/notifications` |
| **Admin** | Third role: driver approvals, withdrawal decisions, all-trips view | `src/modules/admin` |
| **Relay** | The working outbox: sole consumer of the `events` table + scheduled-trip sweeper | `src/relay` |

Each context is a vertical slice — `repository.js` (SQL only), `service.js` (business logic and
transactions), `routes.js` (HTTP + validation) — sharing one Express app (`src/app.js`) and one
`better-sqlite3` connection (`src/db/index.js`). The server-rendered pages live in `src/web/*` and
call the **same service functions** as the JSON API — zero business logic is duplicated in the UI.
That sharing is the point: it is exactly what a later course week takes apart.

### The three journeys

- **Rider** — sign in, request a ride (instant, scheduled, or open-for-bids), pick a vehicle class,
  watch the live fare quote, accept a driver's bid, top up a wallet, and rate the driver.
- **Driver** — register and upload documents, wait for admin approval, go online, accept instant
  work or bid on trips, start/complete rides (which credits earnings), rate riders, and withdraw.
- **Admin** — seeded, never self-registered: approve or reject drivers and their documents, review
  all trips, and approve or reject withdrawals.

## Ownership and seam analysis: why Trips is the clean extraction target

Trips is the module every other context either feeds or is fed by, which makes it look like the
*hardest* thing to extract — and also the thing whose extraction teaches the most:

- **Trips has the fewest true external dependents.** Accounts and Drivers are read from Trips
  (`rider_id`, `driver_id` foreign keys) but never call *into* Trips. Pricing is a pure function
  Trips calls, with no state of its own to migrate. Payments and Ratings are called *by* Trips's
  own service layer inside its own transactions — they are downstream, not upstream.
- **Trips already owns its own consistency boundary.** The lost-update guard
  (`UPDATE trips SET driver_id = ... WHERE status = 'requested' AND driver_id IS NULL`) and the
  transactional completion (trip + payment + event, one `db.transaction`) are both scoped
  entirely to trip rows. Extracting Trips does not require inventing a new distributed
  transaction — it requires noticing the one that already exists as a single-node SQLite
  transaction and deciding what happens to it once Payments is no longer in the same process.
- **Trips is where the business event log already lives.** `trip_events` is deliberately an
  in-monolith log today (see below), and its rows are already shaped like domain events
  (`trip.requested`, `trip.matched`, `trip.enroute`, `trip.completed`, `trip.cancelled`) — the
  extraction exercise is "turn this table into an outbox", not "invent an event model from
  scratch."
- **Everyone else is either simpler to extract (Pricing: stateless, extract first) or has a
  weaker case for extracting at all this early (Accounts/Drivers: mostly CRUD, low coupling, low
  payoff).** Trips is where extracting *actually relieves pain* — it's the highest-write,
  highest-contention, most-frequently-deployed part of the system (see below).

## Known monolith pains (the ones a student will reproduce, on purpose)

- **Single SQLite writer.** `better-sqlite3` is synchronous and one file backs every context.
  Under concurrent load — many riders requesting trips, many drivers accepting, at the same time
  a rating write happens — every write serializes through one connection. `PRAGMA
  journal_mode=WAL` and a 3s `busy_timeout` buy headroom, not immunity: push concurrency far
  enough (or run a second `ride` container against the same file, which this compose setup does
  not do, on purpose, since SQLite does not support multi-writer across processes safely without
  extra tooling) and writes start queuing or failing on `SQLITE_BUSY`. A student who load-tests
  `POST /trips/:id/accept` will find this ceiling directly.
- **Deploy coupling.** A one-line change to fare rounding in Pricing ships in the same image, the
  same deploy, the same restart, as a change to the ratings aggregate formula. There is no way to
  deploy Trips more often than Accounts without deploying all of it.
- **Blast radius.** An unhandled exception, an OOM, a bad migration — any of it takes down
  registration, login, quoting, trip requests, and ratings simultaneously, because they are one
  process. There is no bulkhead between "Ratings is misbehaving" and "no one can request a trip."

These are not bugs to fix in this repository. They are the reason the course exists.

## The domain event log — the outbox precursor

`trip_events` (`src/db/schema.sql`) records every trip state transition —
`trip.requested` / `trip.matched` / `trip.enroute` / `trip.completed` / `trip.cancelled` — as a
row, written in the **same transaction** as the state change it describes (see
`src/modules/trips/service.js`). Nothing publishes these rows anywhere. No broker, no consumer,
no `outbox_status` column. That is deliberate: this table is the shape an outbox takes *before*
you've decided you need one — proof that the event already exists, transactionally consistent
with the state it describes, before a later week adds the publishing half.

## Two outboxes, on purpose

The repo now carries **both halves side by side**:

- **`trip_events`** — the untouched **precursor** described above. Every trip lifecycle transition
  still writes here in its own transaction; nothing consumes it. Do not wire a relay onto it — it is
  the "before" the migration week converts.
- **`events`** — a **working outbox** with a real relay (`src/relay`). Every *new* async concern
  (`review.created`, `bid.accepted`, `trip.completed`, `trip.dispatched`, `withdrawal.*`) writes a
  row here **in the same transaction** as its state change. The relay is the sole consumer: each
  tick **claims** a row with a conditional `UPDATE events SET processed_at = ? WHERE id = ? AND
  processed_at IS NULL` (so a claim succeeds exactly once), then dispatches it — recomputing a
  rating aggregate, writing notifications, or sweeping due scheduled trips. Claim + dispatch happen
  in one transaction, so delivery is at-least-once and a handler never runs against an unmarked
  event. The relay runs in-process; `buildApp()` never starts it (tests stay deterministic and call
  `runRelayOnce()` explicitly), and `src/server.js` starts it on a real boot.

Seeing the precursor and a live outbox in one codebase *is* the delta the migration week teaches.

## Money is transactional; reputation is eventual — on purpose

- **Completion credits the driver in the completion transaction.** `completeTrip`
  (`src/modules/trips/service.js`) flips the trip to `completed`, charges the rider, **and** appends
  the driver's `trip_earning` credit to the wallet ledger inside **one**
  `db.transaction(...).immediate()`. "Trip completed" and "driver paid" commit or roll back together.
- **Review aggregates flow through the relay.** Rating a trip inserts the review row and a
  `review.created` event in one transaction, but the driver's / rider's rolling average is
  recomputed **later**, by the relay — eventually consistent, and honest about it.

## The wallet has no balance column — balance is the ledger sum

`wallet_ledger` is **append-only**. A balance is `SUM(±amount_cents)` over an account's rows; there
is **no** mutable `balance` column anywhere. Each row also stores a `balance_after` — an O(1)
running-balance cache computed inside the same `INSERT` — and a test proves the invariant
`last(balance_after) === SUM(±amount_cents) === the API balance`. Because there is no standalone
balance to update separately from its history, the classic **dual-write hazard** is *structurally
impossible*. Debits are guarded so a balance can never go negative — which is what makes two
concurrent full-balance withdrawals resolve to one success and one `409`.

## Three single-winner races, one pattern

Every concurrency guard is the same shape — a conditional `UPDATE` whose `WHERE` clause is the
precondition, so exactly one of N racers matches a row:

1. **Instant accept** — `UPDATE trips SET driver_id = ... WHERE status = 'requested' AND driver_id IS NULL`.
2. **Bid accept** — `UPDATE trips SET status = 'matched' WHERE status = 'bidding' AND driver_id IS NULL`
   (plus a matching claim on the bid row, which is what makes accept-vs-withdraw resolve cleanly).
3. **Withdrawal hold** — the ledger debit's non-negative guard: two concurrent full-balance
   withdrawals both try to debit; the second's `balance_after` would go negative, so it throws.

## The authorization gate (distinct from authentication)

A driver can hold a valid JWT (authenticated) and still be barred from accepting or bidding until an
admin approves them (not authorized). `drivers.approval_status` is the effective O(1) gate (`403` on
accept/bid); `driver_documents` are the evidence the admin reviews. Approving a driver sets every
document to approved **and** flips the flag, in one transaction. Role mismatches stay `401`
(unchanged convention); the approval gate is a clean `403`.

## Business rules worth reading the code for

- **Lost-update guard** (`trips/repository.js: acceptAtomic`) — a single conditional `UPDATE ...
  WHERE status = 'requested' AND driver_id IS NULL`. Two drivers racing to accept the same trip:
  exactly one `UPDATE` matches a row (200), the other matches zero rows (409). No read-then-write
  gap, so there is nothing to race even under real concurrency.
- **Transactional completion** (`trips/service.js: completeTrip`) — trip status + fare, the
  payment charge, and the `trip.completed` event all commit or roll back together inside one
  `db.transaction`.
- **Idempotency** (`src/db/idempotency.js`) — `POST /trips` and `POST /trips/:id/accept` honor an
  `Idempotency-Key` header. A repeated key on the same endpoint replays the stored
  `{statusCode, body}` instead of repeating the write; the lookup, the write, and the key-save all
  happen inside one transaction.
- **Zone assignment without a geo column.** The `zones` table is exactly `(id, name,
  surge_multiplier)` — pricing state only. Which zone a pickup point falls in is resolved against
  small static bounding boxes in `src/modules/pricing/zones.js`, not stored geometry, so the
  "surge number" (data) and "zone boundary" (code) can change independently.

## Running it

```bash
docker compose up -d --wait ride     # boots healthy: migrates + reseeds a fresh SQLite file every time
docker compose run --rm test         # runs the full node:test suite in-container
docker compose down -v
```

Or locally, without Docker:

```bash
npm install
npm test             # node --test
npm start            # PORT=8080 by default
```

The database reseeds from scratch on every boot (`src/db/bootstrap.js`), so the first trip
requested against a freshly started stack is always id **7001** — deterministic, every time. The
outbox relay runs in-process on a real boot (`RELAY_AUTOSTART` defaults on outside `NODE_ENV=test`).

### Browser walkthrough

Open **`http://localhost:8080/`**. Sign in as a rider (`nong@example.com`), request a ride — pick a
vehicle class and watch the live fare quote, or tick *Bid for it* — then complete the loop as a
driver (`kiat@example.com`) and, if you like, as the admin (`admin@example.com`). Every page is
served by the same process as the JSON API below.

Seeded accounts (password `RideHail-2026!` for all of them):

| Role | Email | Notes |
|---|---|---|
| Rider | `nong@example.com` | has two saved addresses |
| Rider | `somchai@example.com` | |
| Rider | `aom@example.com` | |
| Driver | `kiat@example.com` | online, **pre-approved**, premium class, near Sukhumvit |
| Driver | `preecha@example.com` | online, **pre-approved**, economy class, near Silom |
| Driver | `wanchai@example.com` | offline, **pre-approved**, xl class |
| **Admin** | `admin@example.com` | seeded, never self-registered |

Seeded drivers are **pre-approved** with a vehicle class and two approved documents, so the smoke
test and UI work out of the box. A newly registered driver starts `pending` and must be approved by
the admin before they can accept or bid.

## Smoke-testing with curl

```bash
BASE=http://localhost:8080

# Register + log in a fresh rider and driver
curl -s -X POST $BASE/riders -H 'Content-Type: application/json' \
  -d '{"email":"smoke-rider@example.com","password":"SmokeTest1","name":"Smoke Rider"}'
RIDER_TOKEN=$(curl -s -X POST $BASE/riders/login -H 'Content-Type: application/json' \
  -d '{"email":"smoke-rider@example.com","password":"SmokeTest1"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

curl -s -X POST $BASE/drivers -H 'Content-Type: application/json' \
  -d '{"email":"smoke-driver@example.com","password":"SmokeTest1","name":"Smoke Driver","vehicle_plate":"9ZZ-0001","vehicle_model":"Toyota Vios"}'
DRIVER_TOKEN=$(curl -s -X POST $BASE/drivers/login -H 'Content-Type: application/json' \
  -d '{"email":"smoke-driver@example.com","password":"SmokeTest1"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

# Driver goes online
curl -s -X PATCH $BASE/drivers/me/status -H "Authorization: Bearer $DRIVER_TOKEN" \
  -H 'Content-Type: application/json' -d '{"status":"online"}'

# Quote a fare
curl -s "$BASE/pricing/quote?pickup_lat=13.7367&pickup_lng=100.5626&dropoff_lat=13.7278&dropoff_lng=100.5341"

# Request a trip (idempotent, first id on a fresh boot is 7001)
curl -si -X POST $BASE/trips -H "Authorization: Bearer $RIDER_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: smoke-request-1' \
  -d '{"pickup_addr":"Terminal 21","pickup_lat":13.7367,"pickup_lng":100.5626,"dropoff_addr":"Silom Complex","dropoff_lat":13.7278,"dropoff_lng":100.5341}'
# -> 201, Location: /trips/7001

# Repeat the same Idempotency-Key: same trip, no duplicate
curl -si -X POST $BASE/trips -H "Authorization: Bearer $RIDER_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: smoke-request-1' \
  -d '{"pickup_addr":"Terminal 21","pickup_lat":13.7367,"pickup_lng":100.5626,"dropoff_addr":"Silom Complex","dropoff_lat":13.7278,"dropoff_lng":100.5341}'

# Driver accepts
curl -si -X POST $BASE/trips/7001/accept -H "Authorization: Bearer $DRIVER_TOKEN"
# -> 200

# Anyone accepting an already-matched trip loses: the conditional UPDATE matches zero rows
curl -si -X POST $BASE/trips/7001/accept -H "Authorization: Bearer $DRIVER_TOKEN"
# -> 409 (this is the same guard that makes two real drivers racing on one trip safe — see
#    test/trips.test.js: "driver accept is a lost-update race" for the two-driver version)

# Start, then complete (charges the fare)
curl -s -X POST $BASE/trips/7001/start -H "Authorization: Bearer $DRIVER_TOKEN"
curl -s -X POST $BASE/trips/7001/complete -H "Authorization: Bearer $DRIVER_TOKEN"

# Rider rates the driver
curl -s -X POST $BASE/trips/7001/rating -H "Authorization: Bearer $RIDER_TOKEN" \
  -H 'Content-Type: application/json' -d '{"stars":5,"comment":"Smooth ride"}'

# Auth is enforced
curl -si $BASE/trips                                          # -> 401
curl -si $BASE/trips -H "Authorization: Bearer $RIDER_TOKEN"   # -> 200

# Validation is enforced
curl -si -X POST $BASE/riders -H 'Content-Type: application/json' -d '{"email":"not-an-email"}'
# -> 400
```

### Enrichment features via curl

```bash
BASE=http://localhost:8080

# Vehicle types + a premium quote (fare = economy x 1.6)
curl -s $BASE/vehicle-types
curl -s "$BASE/pricing/quote?pickup_lat=13.7367&pickup_lng=100.5626&dropoff_lat=13.7278&dropoff_lng=100.5341&vehicle_type=premium"

# Admin logs in (seeded, never registerable)
ADMIN_TOKEN=$(curl -s -X POST $BASE/admin/login -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"RideHail-2026!"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

# Approval gate: a freshly registered driver is 403 on accept/bid until approved
curl -s -X POST $BASE/drivers -H 'Content-Type: application/json' \
  -d '{"email":"new-driver@example.com","password":"SmokeTest1","name":"New","vehicle_plate":"5AA-0001","vehicle_model":"Vios","vehicle_type":"economy"}'
# ... POST /trips/:id/accept as this driver -> 403 (driver not approved)
# Admin approves them:
curl -si -X POST $BASE/admin/drivers/<driverId>/approve -H "Authorization: Bearer $ADMIN_TOKEN"

# Wallet: top up (Idempotency-Key honored), balance is the ledger sum, no balance column
curl -s -X POST $BASE/wallet/topup -H "Authorization: Bearer $RIDER_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: topup-1' -d '{"amount_cents":50000}'
curl -s $BASE/wallet -H "Authorization: Bearer $RIDER_TOKEN"

# Bidding: rider opens a trip for bids; two drivers bid; two concurrent accepts -> one 200, one 409
curl -si -X POST $BASE/trips -H "Authorization: Bearer $RIDER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"pickup_addr":"Terminal 21","pickup_lat":13.7367,"pickup_lng":100.5626,"dropoff_addr":"Silom","dropoff_lat":13.7278,"dropoff_lng":100.5341,"ride_type":"bidding","max_fare_cents":20000}'
# ... drivers POST /trips/:id/bids, rider POST /trips/:id/bids/:bidId/accept

# Driver earnings + withdrawal (a hold is placed immediately; over-balance -> 409)
curl -s $BASE/drivers/me/earnings -H "Authorization: Bearer $DRIVER_TOKEN"
curl -si -X POST $BASE/drivers/me/withdrawals -H "Authorization: Bearer $DRIVER_TOKEN" \
  -H 'Content-Type: application/json' -d '{"amount_cents":5000}'
```

## Tests

`test/` uses Node's built-in test runner (`node:test`) + `supertest` against the Express app
in-process — no server socket, no fixtures on disk. Each test file boots its own isolated
in-memory SQLite database (`config.dbPath` defaults to `:memory:` when `NODE_ENV=test`), so files
run independently and `test/trips.test.js`'s very first trip is always id 7001.

Coverage includes: registration + login for both roles, 401 on missing/invalid tokens, 400 on
validation failures, the driver-accept lost-update race (two accepts on one trip — one 200, one
409), transactional completion (fare charged, payment recorded, `trip.completed` event written,
**driver credited in the same tx**), idempotent replay of `POST /trips`, `POST /trips/:id/accept`
and `POST /wallet/topup`, cancellation with a refund of an already-charged payment, one-rating-per-trip,
pagination headers, and the health/ready probes.

The enrichment adds test files for: vehicle-type pricing, the **bid-accept race** and
accept-vs-withdraw (one winner), the **wallet ledger** (top-up credits, completion credits the
driver, `last(balance_after) === SUM`, refund on cancel), the **withdrawal hold** (immediate debit,
over-balance 409, two concurrent full-balance withdrawals → one winner, reject reverses), the
**driver-approval gate** (unapproved → 403 on accept/bid, admin approve flips it, `/admin/*` → 401
for non-admins), **two-way reviews** (aggregates only after `drainRelay()`, events claimed once),
**scheduled** rides (dispatch manual + swept), the **relay** (claim idempotency, notification
fan-out), and the **EJS UI** (same process serves pages + JSON + DB). Tests do not auto-start the
relay; they drive it via `test-helpers/relay.js`'s `drainRelay()`. All original tests still pass.

```bash
npm test
```

## Constraints this build honors

Offline-runnable, one `docker compose up`, deterministic reseed on every boot. No API gateway, no
external identity provider, no external message broker, no observability stack, and no service
extraction — those are exactly what later course weeks add. The outbox **relay** here runs
*in-process* (a `setInterval` loop, not a separate broker or worker container), which is the point:
it is the working outbox a single process can own before the migration week pulls it out. This
monolith still has that work left in it.
