# 002 - Extract Trips (the README's first seam)

Status: **done** - Trips is extracted, routed by nginx, and the monolith has no trip tables left.
Owner: Area A.

| Stage | What | Status |
|---|---|---|
| 1 | Trips service (own Postgres): lifecycle, bidding, scheduled rides; monolith `/internal/` API for money, drivers, events | done |
| 2 | Monolith callers use the Trips service: web pages (as the signed-in user), admin, payments, ratings; sweeper moved out of the monolith relay | done |
| 3 | Cut-over in nginx; `trips`, `bids`, `trip_events`, `cancellation_reasons` dropped from the monolith; whole-system tests through the gateway | done (measure: see below) |

Stages 2 and 3 had to land together: if the web pages wrote trips to the Trips service while the
JSON API still wrote them to the monolith, there would be two trip databases disagreeing.

## Routing (gateway/nginx.conf)

| Path | Goes to | Why |
|---|---|---|
| `/trips/:id/rating`, `/trips/:id/driver-rating` | monolith | ratings feed rider/driver reputation, which the monolith owns (nginx regex beats the prefix) |
| every other `/trips...`, `/drivers/me/bids` | Trips | the trip lifecycle and bidding |
| `/pricing/...`, `/vehicle-types` | Pricing | fares and the vehicle catalog |
| `/internal/...` | nobody (404) | service-to-service only |
| everything else | monolith | accounts, drivers, wallet, withdrawals, notifications, admin, web pages |

## What the Trips service owns

Tables (in `trips-db`): `trips`, `bids`, `trip_events`, `cancellation_reasons`, `idempotency_keys`.
`rider_id` / `driver_id` are monolith ids and `zone_id` / `vehicle_type_id` are Pricing ids: plain
integers, no foreign keys, because those rows live in other databases.

## What crosses the new boundary

| Call | From -> To | Why |
|---|---|---|
| `POST /internal/locate`, `POST /internal/fare` | Trips -> Pricing | distance/zone on request, fare on completion |
| `GET /internal/drivers/:id` | Trips -> monolith | approval gate (403) before accept / bid |
| `POST /internal/settlements` | Trips -> monolith | trip completed: charge rider + credit driver + notification, ONE monolith transaction, keyed by trip id |
| `POST /internal/trip-cancellations` | Trips -> monolith | trip cancelled: refund if charged + notification, one transaction |
| `POST /internal/refunds` | Trips -> monolith | compensating action when completion loses a race |
| `POST /internal/events` | Trips -> monolith | `bid.accepted`, `trip.dispatched` into the monolith outbox for its relay |
| `GET /internal/trips/:id`, `GET /internal/trips` | monolith -> Trips | payments/ratings participant checks, admin "all trips" |
| `GET /internal/bids/:id`, `GET /internal/cancellation-reasons` | monolith -> Trips | driver "withdraw bid" button, cancel forms |
| public `/trips` API with the user's own token | monolith web pages -> Trips | rider and driver pages act AS the signed-in user, so Trips checks who they are itself |

`/internal/*` is blocked at nginx and exempt from the monolith's public rate limit.

## Facts from our own runs

- Whole-system tests through the gateway: 5 pass (`docker compose run --rm e2e-test`): API happy path
  with money + rating + notifications, bidding, the browser journey (rider form -> driver pages ->
  admin list), `/internal/` hidden, bad tokens refused by Trips itself.
- Monolith's own tests: 40 pass (trip/bidding/scheduled tests moved to Trips; the rest use
  `/internal/settlements` and a small fake Trips for trip lookups).
- After the cut-over (`node scripts/measure-baseline.js 50 after-trips`): create p50 = 4.8 ms,
  accept p50 = 4.4 ms, complete p50 = 6.3 ms, whole trip p50 = 18.9 ms (baseline: 8.7 ms).
- Trips end-to-end tests: 22 pass (`docker compose run --rm trips-test`) - the monolith's own
  trips / bidding / scheduled tests, ported, plus checks that the money landed in the monolith.
- Both single-winner races still hold on Postgres: two drivers accepting one trip -> one 200, one 409;
  two bid accepts -> one winner; accept vs withdraw -> one winner.
- Monolith tests still 67 pass with the new `/internal/` API.
- With Pricing stopped: requesting a trip -> 503 "pricing service unavailable"; listing trips still 200.

## Decisions taken on the way (be ready to explain each)

1. **Money stays in the monolith.** Completion calls `settlements` first (idempotent by trip id), then
   marks the trip completed in our database. If that loses a race (e.g. cancelled meanwhile) and the
   trip is not completed, we call `refunds` - a compensating action.
2. **Network calls happen outside our database transactions**, so a slow service never holds row locks.
3. **Trip ids are never reused.** Primed to 7001 once per new database. Found the hard way: a test reset
   that rewound ids made the monolith's old payment for trip 7004 look like the new trip 7004's.
4. **Notifications go to the monolith over plain HTTP, best effort, after our commit.** A lost
   notification never undoes a trip change. Area C replaces this with an outbox + RabbitMQ.
5. **Tokens:** Trips verifies the monolith's JWTs itself, with the shared secret. Area B moves this to Keycloak.
   The web pages forward the signed-in user's own token to Trips, so Trips (not the monolith) decides
   what that user may do.
6. **Ratings stayed in the monolith** although their URLs are under `/trips`: one regex rule in nginx.
7. **The monolith's tests use a fake Trips** for "who is on trip N?" lookups; the real Trips is
   tested end to end in its own suite and through the gateway.
8. **Internal calls are exempt from the monolith's rate limit**: they all come from one container IP.

## Open for the team

- Area C: turn completion (settle -> complete -> refund on failure) into the saga; outbox + RabbitMQ for events.
- Area D: timeouts are in (2 s); add retries with backoff + jitter and idempotency keys on these calls.

## Four-part defence (write this yourself, in your own words)

- **Claim:**
- **Alternative we rejected (stated fairly):**
- **Evidence from our own runs that would read differently under that alternative:**
- **Tradeoff we accept:**
