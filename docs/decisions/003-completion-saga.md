# 003 - Area C, step 1: the trip-completion saga

Status: **step 1 done** (persistent saga + recovery sweep), on branch `area-c-saga`.
Step 2 (outbox + RabbitMQ for events) is **not started** - see "Next: step 2" at the end.

Read `002-trips-seam.md` first: this builds on the Trips extraction described there.

---

## 1. The problem we fixed

Completing a trip touches two services and two databases:

```
Trips service (Postgres)                 Monolith (SQLite)
------------------------                 -----------------
                                         1. settle: charge rider, credit driver
2. mark the trip 'completed'
3. if 2 lost a race -> ask for a refund  (compensating action)
```

No single transaction can cover both databases. The version from `002` did these steps in
order, but kept the progress **only in memory**. It was correct when nothing failed, and wrong
in these cases (all reproducible on `main` before this change):

| # | What happens | Result before this change |
|---|---|---|
| 1 | Trips crashes / is redeployed between step 1 and step 2 | Rider charged, trip stuck in `enroute`, nothing records it |
| 2 | Step 2 fails with an error that is not a lost race (e.g. Trips' Postgres hiccups) | No refund, no retry: rider charged for a trip that never completes |
| 3 | The refund call in step 3 fails (monolith down at that moment) | Refund lost; the new error also hides the original 409 |
| 4 | Settle times out on our side but the monolith processed it | Trips thinks nothing happened; trip stays `enroute` |

The common cause: **the saga did not record its own state.**

## 2. What we built

### 2.1 State machine

```
started --settle ok--> settled --trip marked completed (same tx)--> completed   [done]
                          |
                          +--trip no longer enroute (lost a race)--> compensating --refund ok--> refunded   [done]
```

- `completed` and `refunded` are terminal. Everything else is "in flight".
- **Transient failure** (service down, timeout, DB error): the saga **stays where it is**, records
  the error, and is moved on later by the recovery sweep (*forward recovery*).
- **Business failure** (the trip was cancelled meanwhile, so it can no longer complete): the saga
  **compensates** with a refund.
- This split is the fix for cases 2 and 3 above: before, any non-409 error was neither retried nor
  refunded.

### 2.2 The `completion_sagas` table (Trips' own Postgres)

| Column | Why |
|---|---|
| `trip_id` PRIMARY KEY, FK to `trips` | One saga per trip. Two concurrent "complete" calls cannot create two sagas (`INSERT ... ON CONFLICT DO NOTHING`). |
| `rider_id`, `driver_id` | Needed for settle/refund without re-reading anything else. |
| `fare_cents` | **The fare is fixed once, when the saga starts.** A retry minutes later charges the same amount even if Pricing changed. |
| `state` + CHECK | Where the saga is. CHECK allows only the 5 states. |
| `settlement_json` | The monolith's settle response (payment, driver earning). Used for the `trip.completed` event and to answer a repeated "complete" with the same result. |
| `attempts`, `last_error` | How many times a step failed and why. Visible evidence; also the give-up limit. |
| `created_at`, `updated_at` | ISO text, like every other table in this service. The sweep uses `updated_at` to find stuck sagas. |

Index on `state` for the sweep.

### 2.3 Rules that make it safe

1. **Every state change is one conditional UPDATE** - `UPDATE ... SET state = 'settled' WHERE trip_id = $1 AND state = 'started'` (`repository.moveSaga`).
   Same pattern as `acceptAtomic`. If the request and the sweep both try to move the same saga,
   exactly one gets `rowCount 1`; the other changes nothing. No locks held across network calls
   (keeps decision 2 of `002`).
2. **Marking the trip completed and moving the saga to `completed` happen in ONE transaction.**
   The trip can never be `completed` while its saga says `settled`, or the reverse.
3. **Every step can be repeated.** Settle and refund in the monolith are idempotent by trip id
   (`/internal/settlements`, `/internal/refunds`), so a retry never charges or refunds twice.
   The saga relies on this - if anyone changes those endpoints, this guarantee must be kept.
4. **The sweep only picks sagas untouched for 10 s**, so it does not race a request that is still
   working on its own saga (and even if it did, rule 1 makes that harmless).
5. **Give up after 20 failed attempts.** The saga stays in its last state with `last_error`, and the
   sweep stops picking it. A human must look (see "Known limitations").

### 2.4 Behaviour seen by the driver's app (API contract)

- Normal case: unchanged - `200` with `{ trip, payment, driver_earning_cents }`.
- Monolith down: the error is returned as before (`503`), **but the completion is not lost** - the
  sweep finishes it. When the app retries later it gets `200` with the same payment.
- Repeating "complete" on a trip whose saga already completed: `200` with the same answer
  (was `409` before). This makes a mobile retry safe.
- Trip cancelled meanwhile: `409`, and the rider is refunded (as before, but now the refund is retried
  until it succeeds).

## 3. Files changed (all in `services/trips/src/`)

| File | Change |
|---|---|
| `db.js` | New table `completion_sagas` + index in `SCHEMA`. `resetForTests` deletes it **before** `trips` (FK). |
| `repository.js` | New section "completion sagas": `insertSaga`, `findSaga`, `moveSaga`, `recordSagaError`, `listStuckSagas`, all exported. |
| `service.js` | `completeTrip` rewritten to use the saga. New `advanceSaga(tripId, requestId)` (one step at a time, safe to call again from anywhere) and `recoverStuckSagas()` (exported). |
| `server.js` | New `startSagaRecovery()` timer next to the scheduler; started and stopped the same way (only when `config.schedulerAutostart`). |

Nothing outside the Trips service changed. No change to the monolith, the gateway or Pricing.

### Settings (environment variables, all optional)

| Variable | Default | Meaning |
|---|---|---|
| `SAGA_RECOVERY_INTERVAL_MS` | `5000` | How often the sweep runs |
| `SAGA_STALE_MS` | `10000` | A saga is "stuck" if untouched this long |
| `SAGA_MAX_ATTEMPTS` | `20` | Stop retrying after this many failures |

## 4. How to check it works

### 4.1 Test suites (results on 2026-11-07)

```
docker compose up -d --build trips
docker compose run --rm trips-test     # 22/22 pass (unchanged count)
docker compose run --rm e2e-test       # 4/5 pass
```

The one e2e failure ("the browser journey still works", redirect to `/login?next=/web/trips`) was
**already failing on `main` before this change** - it is a web-cookie/auth issue on `/web/trips`,
not related to the saga. Owner: Area A/B.

### 4.2 Look at the sagas

```
docker compose exec trips-db psql -U trips -d trips -c "SELECT trip_id, state, attempts, last_error FROM completion_sagas ORDER BY trip_id DESC LIMIT 10;"
```

(On Windows PowerShell 5.1, do not wrap this in `sh -c '...'` - PowerShell drops the inner quotes.)

### 4.3 The failure demo (the main evidence)

```
powershell -ExecutionPolicy Bypass -File scripts\area-c-saga-recovery.ps1
```

It requests and starts a trip, **pauses the monolith**, completes the trip (gets `503`), unpauses the
monolith, and then waits **without any retry by hand**. Output saved in
`docs/evidence/area-c-saga-recovery.txt`. The run on 2026-11-07:

- after the failed request: saga `started`, `attempts = 1`, `last_error = monolith service unavailable`
- 13 s after the monolith came back: saga `completed`, trip `completed`
- driver balance changed by **10191 = exactly one trip's earning**, although settle was called twice
- a repeated "complete" returned the same payment (id 11)

`pause` (not `stop`) is deliberate: the paused monolith still receives the settle request and
processes it **after** Trips has timed out - case 4 above, the one that would double-charge without
idempotency. The script is PowerShell; a teammate on macOS/Linux can follow the same steps by hand
or port it to bash for the week-14 `scripts/beat*.sh` demo scripts.

## 5. Notes for the other areas

- **Area B (Keycloak):** no impact. The saga does not read tokens; the sweep runs with no user.
  Keep `/internal/settlements` and `/internal/refunds` reachable from Trips after the change.
- **Area D (retries):** retries with backoff *inside* one HTTP call (in `clients/http.js`) fit fine
  under the saga - settle/refund are idempotent, so a retried call is safe. The saga's own sweep is
  the *outer* retry. Suggest: keep D's in-call retries short (a few attempts, total well under
  `SAGA_STALE_MS`) so a request does not still be retrying when the sweep picks the saga up. If you
  add idempotency keys on the internal calls, the trip id is already the natural key for these two.
- **Area E (observability):** useful signals already logged as JSON by Trips:
  `"msg":"saga recovered"` (with `from` / `to` state) and `"msg":"saga still stuck"` (with
  `attempts`, `err`). Good metrics/alerts: number of sagas not in a terminal state; any saga with
  `attempts >= SAGA_MAX_ATTEMPTS` (needs a human); time from `created_at` to `completed`.

## 6. Known limitations (honest list)

1. **A saga that hits 20 attempts is only logged.** Nothing alerts anyone and there is no admin
   screen for it. Needs Area E's alert or an admin endpoint.
2. **Cancel during an in-flight completion ends correct but noisy.** If the driver cancels after the
   saga started but before settle succeeded, the cancel finds nothing to refund; the saga then
   settles (charges), fails to complete the cancelled trip, and refunds. Final money is right, but the
   rider sees a charge and a refund. Possible improvement: check the trip is still `enroute` before
   settling, or block cancel while a completion saga is in flight.
3. **A permanent settle error (e.g. a 4xx from the monolith) is retried like a transient one** until
   the attempt limit. Could be classified and failed fast.
4. **The outage test is a script, not part of `trips-test`.** The suites cannot pause containers.
5. **The sweep runs only where `config.schedulerAutostart` is on.** Several Trips replicas would all
   run it; rule 1 makes that safe, just wasteful.

## 7. Next: step 2 - outbox + RabbitMQ (not started)

Today some events still go to the monolith over plain HTTP, best effort (`emit()` in
`service.js`, used for `trip.dispatched` and `bid.accepted`) - if the monolith is down, the
notification is lost (decision 4 in `002`). Plan:

1. `trip_events` is already written in the same transaction as each state change - it is our outbox.
   Add `published_at TEXT NULL`.
2. A relay in Trips (a timer like the sweep) reads unpublished rows in id order, publishes each to a
   RabbitMQ exchange (e.g. `trips.events`, routing key = event type), and sets `published_at` only
   after the broker confirms (publisher confirms).
3. The monolith consumes the queue and creates notifications. Delivery is at-least-once, so the
   consumer stores processed event ids and ignores repeats.
4. Remove `emit()` / `monolith.emitEvent` once the consumer is live.
5. Evidence: stop RabbitMQ or the monolith, do a bid accept, restart, show the notification
   arrives exactly once.

To start, look at: the `rabbitmq` service in `docker-compose.yml` (user/password come from
`RABBITMQ_USER` / `RABBITMQ_PASSWORD` in `.env`), `services/trips/package.json` (an AMQP client
such as `amqplib` must be added), and how the monolith's `/internal/events` and outbox relay work today.

## 8. Four-part defence

Course rule: written by the Area C owner in their own words. Points to cover:

- **Claim:**
- **Alternative we rejected (stated fairly):** (e.g. a distributed transaction / 2PC across both
  databases, or keeping the in-memory version and relying on the driver to retry)
- **Evidence from our own runs that would read differently under that alternative:**
  (e.g. section 4.3: what would the saga table, trip status and driver balance have shown?)
- **Tradeoff we accept:** (e.g. eventual consistency: for ~10-15 s the rider is charged while the
  trip still shows `enroute`; one more table and a background timer)
