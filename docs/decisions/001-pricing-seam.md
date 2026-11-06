# 001 - Extract Pricing as the second seam (done first, as the warm-up)

Status: done (step 1). Owner: Area A.

## What moved

| From the monolith | To the Pricing service (`services/pricing`, own Postgres) |
|---|---|
| `src/modules/pricing/` (quote maths, zone boxes) | `src/fares.js` (unchanged maths) |
| `src/modules/vehicles/` repository + route | `src/db.js`, `GET /vehicle-types` |
| tables `zones`, `vehicle_types` | same tables in `pricing-db`, same rows, **fixed ids** |
| `GET /pricing/quote`, `GET /vehicle-types` | same paths and JSON, routed by nginx |

## The new boundary (what crosses it)

| Call | Who calls | When |
|---|---|---|
| `GET /pricing/quote` | browser / API clients via nginx | live fare quote |
| `GET /vehicle-types` | browser / API clients via nginx | vehicle picker |
| `POST /internal/locate` | monolith | requesting a trip: distance, zone id, vehicle-type id |
| `POST /internal/fare` | monolith | completing a trip: the fare to charge |
| `GET /internal/catalog` | monolith | vehicle classes + zones, cached, refreshed every 60 s |

`/internal/*` is reachable only inside the Docker network; nginx returns 404 for it.

## Facts from our own runs (fill in the numbers)

- Pricing service tests: 9 pass (`docker compose run --rm pricing-test`). 5 of them are the monolith's own pricing tests, moved unchanged.
- Monolith tests: 67 pass (`docker compose run --rm monolith-test`) = 72 before, minus 6 that moved to Pricing, plus 1 new cross-seam test.
- The monolith source no longer reads or writes `zones` or `vehicle_types` (both tables are dropped from its schema).
- With Pricing stopped: login, wallet and trip list still work; requesting a trip and the home page return 503.
- Baseline before extraction (`docs/evidence/baseline-...md`): create trip p50 = 2.3 ms, p95 = 3.0 ms.
- After extraction (`node scripts/measure-baseline.js 50 after-pricing`): create trip p50 = 3.7 ms, p95 = 5.8 ms; complete p50 = 3.7 ms.

## Things we decided on the way (be ready to explain each)

1. `vehicle_types` moved with Pricing (the multiplier is a pricing rule), not left in the monolith.
2. Ids are a cross-service contract: the monolith keeps `zone_id` / `vehicle_type_id` as plain integers, with no foreign keys (the rows live in another database).
3. Network calls happen **before** the SQLite transaction, because better-sqlite3 transactions cannot wait for a reply.
4. The catalog is cached in the monolith (stale for up to 60 s) so the synchronous code that shows vehicle names did not have to change.
5. If Pricing is down, only the routes that need it fail (503); the rest of the monolith keeps working.
6. No retries yet (Area D adds timeout + retry + idempotency key on these calls).

## Four-part defence (write this yourself, in your own words)

- **Claim:**
- **Alternative we rejected (stated fairly):**
- **Evidence from our own runs that would read differently under that alternative:**
- **Tradeoff we accept:**
