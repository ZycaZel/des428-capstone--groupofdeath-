# 002 - Extract Trips (the README's first seam)

Status: **stage 1 of 3 done** - the Trips service is built, tested and running, but NOT routed yet
(nginx still sends `/trips` to the monolith). Owner: Area A.

| Stage | What | Status |
|---|---|---|
| 1 | Trips service (own Postgres): lifecycle, bidding, scheduled rides; monolith `/internal/` API for money, drivers, events | done |
| 2 | Monolith callers use the Trips service: web pages, admin, payments, ratings; sweeper removed from the monolith relay | to do |
| 3 | Cut-over in nginx; drop `trips`, `bids`, `trip_events`, `cancellation_reasons` from the monolith; tests end-to-end; measure | to do |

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
| `GET /internal/trips/:id`, `GET /internal/trips` | monolith -> Trips | (stage 2) payments/ratings participant checks, admin pages |

`/internal/*` is blocked at nginx and exempt from the monolith's public rate limit.

## Facts from our own runs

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
6. **Internal calls are exempt from the monolith's rate limit**: they all come from one container IP.

## Open for the team

- Area C: turn completion (settle -> complete -> refund on failure) into the saga; outbox + RabbitMQ for events.
- Area D: timeouts are in (2 s); add retries with backoff + jitter and idempotency keys on these calls.

## Four-part defence (write this yourself, in your own words)

- **Claim:**
- **Alternative we rejected (stated fairly):**
- **Evidence from our own runs that would read differently under that alternative:**
- **Tradeoff we accept:**
