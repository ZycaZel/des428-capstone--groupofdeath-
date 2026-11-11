# 003 - Area C: keep data correct (completion saga + event outbox)

Status: **done** (saga with recovery sweep; transactional outbox -> RabbitMQ -> deduplicating consumer).

| Step | What | Branch | State |
|---|---|---|---|
| 1 | Trip-completion saga with recovery sweep | `area-c-saga` (already contained in `area-d-resilience`, PR #4) | **done** |
| 2 | Transactional outbox in Trips + RabbitMQ + consumer in the monolith | `area-c-outbox` (built on top of `area-d-resilience` @ `230a86c`) | **done** |

Merge order: PR #4 (B + C step 1 + D) first, then `area-c-outbox`.

Read `002-trips-seam.md` first: this builds on the Trips extraction described there.

---

# Part 1 - the trip-completion saga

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
in these cases:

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

### 2.3 Rules that make it safe

1. **Every state change is one conditional UPDATE** - `UPDATE ... SET state = 'settled' WHERE trip_id = $1 AND state = 'started'` (`repository.moveSaga`). Same pattern as `acceptAtomic`: if the request and the sweep both try to move one saga, exactly one wins.
2. **Marking the trip completed and moving the saga to `completed` happen in ONE transaction.**
3. **Every step can be repeated.** Settle and refund are idempotent by trip id (and, since Area D, also by an `Idempotency-Key`), so a retry never charges or refunds twice.
4. **The sweep only picks sagas untouched for 10 s**, so it does not race a request that is still working on its own saga.
5. **Give up after 20 failed attempts.** The saga stays in its last state with `last_error`, and a human must look.

### 2.4 Behaviour seen by the driver's app

- Normal case: unchanged - `200` with `{ trip, payment, driver_earning_cents }`.
- Monolith down: `503` as before, **but the completion is not lost** - the sweep finishes it.
- Repeating "complete" on a completed trip: `200` with the same answer (was `409`). Safe mobile retry.
- Trip cancelled meanwhile: `409`, and the rider is refunded (the refund is now retried until it succeeds).

### 2.5 Orchestration, not choreography

**What the code does.** The saga is *orchestrated*: one place, `advanceSaga` in the Trips service,
drives every step. It calls the monolith to settle, marks the trip completed in its own database (in
the same transaction as the saga row), and calls the monolith to refund when it lost a race. The
saga's state lives in one row of `completion_sagas`; the recovery sweep resumes from that row. The
events in Part 2 (RabbitMQ) only carry notifications: no step of the saga waits for an event.

**Why (the Area C owner's reasoning):**
- Why orchestration here: centralised control and easier recovery. The saga's state lives in one row of
  `completion_sagas`, so the recovery sweep reads that row and resumes from the exact step.
- The choreography alternative, stated fairly: looser coupling and easier extension. Each service reacts
  to events on its own, so a new step could be added without changing Trips.
- Evidence from our runs that would read differently under choreography: our outage run
  (`docs/evidence/area-c-saga-recovery.txt`) shows the saga completing 13 s after the monolith came back,
  with a single payment. Under choreography that result would rest on event handling (every event
  delivered and handled once) instead of one saga row the sweep can read.
- What we pay for it: an extra table (`completion_sagas`), a sweep timer, and tighter API coupling:
  Trips must know the monolith's settle and refund calls.

## 3. Step 1 files (all in `services/trips/src/`)

| File | Change |
|---|---|
| `db.js` | Table `completion_sagas` + index. `resetForTests` deletes it before `trips` (FK). |
| `repository.js` | `insertSaga`, `findSaga`, `moveSaga`, `recordSagaError`, `listStuckSagas`. |
| `service.js` | `completeTrip` runs the saga; `advanceSaga` (one step at a time, safe to call again); `recoverStuckSagas`. |
| `server.js` | `startSagaRecovery()` timer next to the scheduler. |

Settings: `SAGA_RECOVERY_INTERVAL_MS` (5000), `SAGA_STALE_MS` (10000), `SAGA_MAX_ATTEMPTS` (20).

## 4. Step 1 evidence

`scripts/area-c-saga-recovery.ps1` -> `docs/evidence/area-c-saga-recovery.txt`

It starts a trip, **pauses the monolith**, completes the trip (`503`), unpauses the monolith, and
waits with **no retry by hand**. Results (2026-11-07 on the C branch, and again 2026-11-09 on the
combined B + C + D code):

- after the failed request: saga `started`, `attempts = 1`, `last_error = monolith service unavailable`
- ~13 s after the monolith came back: saga `completed`, trip `completed`
- driver balance changed by **10191 = exactly one trip's earning**, although settle was called twice
- a repeated "complete" returned the same payment

`pause` (not `stop`) is deliberate: the paused monolith still receives the settle request and
processes it **after** Trips has timed out - case 4 above, the one that would double-charge
without idempotency.

---

# Part 2 - the event outbox (bid.accepted, trip.dispatched)

## 5. The problem we fixed

Two events that the monolith must act on are raised by Trips:

- `bid.accepted` - the monolith notifies the winning driver, the losing drivers and the rider
- `trip.dispatched` - a scheduled trip went live; the monolith notifies the rider

Before step 2 they were sent with `emit()` -> `POST /internal/events`, **after** the trip's
transaction committed, **best effort** (decision 4 in `002`). So:

| What happens | Result before step 2 |
|---|---|
| Monolith down when a bid is accepted | Notification lost for good (the error was only logged) |
| Trips crashes between its commit and the HTTP call | Notification lost; nothing records that it was owed |

(`trip.completed` and `trip.cancelled` were already safe: the monolith writes them itself, inside
the settlement / cancellation transaction.)

## 6. What we built

```
Trips (one transaction):            Trips relay (every 1 s):           Monolith consumer:
  state change                        read unpublished rows              take message from queue
  + INSERT INTO outbox      ---->     publish to RabbitMQ       ---->    in ONE transaction:
                                      wait for broker confirm              remember event_id
                                      set published_at                     INSERT INTO events (our outbox)
                                                                         ack
                                                                       existing relay -> notifications
```

### 6.1 Trips: the transactional outbox

- New table `outbox` (`id`, `event_id` UUID UNIQUE, `type`, `trip_id`, `payload_json`,
  `created_at`, `published_at`, `attempts`, `last_error`), with a partial index on unpublished rows.
- `acceptBid` and `dispatchOne` write the event **in the same transaction** as the state change.
  If the transaction rolls back, the event never exists; if it commits, the event cannot be lost.
- A separate table, not `trip_events`: `trip_events` is Trips' own lifecycle log (tests check its
  exact contents); `outbox` is only for messages to other services.
- `emit()` was removed from `service.js`.

### 6.2 Trips: the relay (`services/trips/src/relay.js`)

- Every `OUTBOX_INTERVAL_MS` (1 s) it reads unpublished rows **in id order** and publishes each to
  the topic exchange `trips.events` (routing key = event type), `persistent`, `messageId = event_id`.
- Uses **publisher confirms**: `published_at` is set only after RabbitMQ confirms it has the message.
- Broker down: nothing is marked, rows wait, the next tick tries again (log:
  `rabbitmq unavailable; outbox rows wait`). It stops at the first failure so a later event never
  overtakes an earlier one.
- Timeouts on connect (3 s) and confirm (5 s), so a frozen broker cannot hang the relay.

### 6.3 Monolith: the consumer (`monolith/src/consumers/tripEvents.js`)

- Consumes the durable queue `monolith.trip-events` (bound to `bid.accepted` and `trip.dispatched`).
- For each message, **one SQLite transaction**: `INSERT OR IGNORE` the `event_id` into
  `consumed_messages`; if it was new, insert the event into the monolith's existing `events` outbox.
  Then **ack**. The existing relay (`src/relay`) creates the notifications, unchanged.
- Delivery is **at-least-once** (the relay may re-publish after a crash; the broker redelivers if
  we die before acking). The `event_id` check makes a repeat a no-op: **exactly one notification**.
- Our DB fails -> `nack` with requeue after 1 s. A malformed message (bad JSON, unknown type) can
  never succeed -> logged and dropped.
- Broker down -> reconnect every 3 s.

### 6.4 Topology is declared by both sides

Both the Trips relay and the monolith consumer declare the exchange, the queue and its bindings
(declaring is idempotent). Otherwise, if Trips published before the monolith ever started, RabbitMQ
would drop the message (an exchange with no bound queue). **If you change the queue, change both
files.**

## 7. Step 2 files

| File | Change |
|---|---|
| `services/trips/package.json` | + `amqplib` 0.10.4 |
| `services/trips/src/config.js` | `rabbitmqUrl`, `outboxIntervalMs` |
| `services/trips/src/db.js` | Table `outbox` + index; `resetForTests` deletes it |
| `services/trips/src/repository.js` | `insertOutbox`, `listUnpublished`, `markPublished`, `recordPublishError` |
| `services/trips/src/service.js` | `dispatchOne` and `acceptBid` write to the outbox in-transaction; `emit()` removed |
| `services/trips/src/relay.js` | **new** - the outbox relay |
| `services/trips/src/server.js` | `startOutboxRelay()` timer; closes the connection on shutdown |
| `monolith/package.json`, `package-lock.json` | + `amqplib` 0.10.4 |
| `monolith/src/config.js` | `rabbitmqUrl`, `consumerAutostart` (off in tests, like the relay) |
| `monolith/src/consumers/tripEvents.js` | **new** - the consumer; creates `consumed_messages` |
| `monolith/src/server.js` | starts / stops the consumer |
| `docker-compose.yml` | `RABBITMQ_URL` for trips and monolith; both `depends_on: rabbitmq` |

Settings: `RABBITMQ_URL`, `OUTBOX_INTERVAL_MS` (1000), `CONSUMER_AUTOSTART`.
The RabbitMQ user/password in `RABBITMQ_URL` come from `.env`; keep them free of `@ : / #`.

## 8. Step 2 evidence

### 8.1 Normal path

`docker compose run --rm e2e-test`: **"bidding through the gateway ... the loser is told" passes**
(it failed on step 2a, when Trips published but nothing consumed yet). The monolith log shows each
event once: `"msg":"trip event consumed","result":"stored"`.

### 8.2 Outages

`scripts/area-c-outbox-recovery.ps1` -> `docs/evidence/area-c-outbox-recovery.txt`

A rider opens a bidding trip; kiat bids (wins), preecha bids (loses); the rider accepts kiat's bid.
Run on 2026-11-09:

**A. Monolith paused during the accept**
- accept bid -> **200** (Trips does not need the monolith to accept a bid)
- outbox row `published = t`; queue `monolith.trip-events`: `messages_unacknowledged = 1`
  (delivered to the frozen consumer, not acked, so not deleted)
- monolith unpaused -> preecha notified **1** time within 2 s; 5 s later still 1; queue back to 0

**B. RabbitMQ stopped during the accept**
- accept bid -> **200** (the rider is not blocked by the broker)
- outbox row `published = f`; Trips log repeats `rabbitmq unavailable; outbox rows wait`,
  `pending: 1` (`ETIMEDOUT`, then `ECONNREFUSED` every tick)
- RabbitMQ started -> row `published = t` after ~9 s -> preecha notified **1** time; 5 s later still 1

Result: `PASS: both outages delayed the notification; neither lost it nor sent it twice.`
Before step 2, both scenarios lost the notification.

---

# Part 3 - for the rest of the team

## 9. Test status on the combined code (2026-11-09)

| Suite | Result | Note |
|---|---|---|
| `pricing-test` | 9/9 | |
| `monolith-test` | 40/40 | the consumer does not start in tests (`consumerAutostart` off) |
| `e2e-test` | 3/5 | **bidding now passes.** Failing: *happy path* at its last line (`events.body.map is not a function`) and *browser journey* (`/login?next=/web/trips`) |
| `trips-test` | 18/22 | failing tests all call `/internal/*` directly and get `401` |

The remaining failures are **not caused by Area C**: they come from the service-token check on
`/internal/*` (Area B) - the test's call to `/internal/trips/:id/events` or `/internal/settlements`
is refused, so the body is an error object instead of a list. They already failed on
`area-d-resilience` before step 2. Note for Area B: Keycloak has no healthcheck and no service
waits for it, so tests started too early can also fail to get a token.

## 10. Notes for the other areas

- **Area B (Keycloak):** the broker path uses RabbitMQ credentials, not Keycloak tokens. Nothing
  calls `POST /internal/events` any more (see limitation 4). Settle / refund / cancellations still
  go over `/internal/*` with service tokens.
- **Area D (retries):** in-call retries (`clients/http.js`) sit under the saga's outer retry;
  settle/refund are idempotent by trip id and Idempotency-Key. Keep in-call retries well under
  `SAGA_STALE_MS`. The relay and consumer have their own retry (every tick / every 3 s); they do
  not use `clients/http.js`.
- **Area E (observability):** useful signals already logged as JSON:
  Trips - `saga recovered`, `saga still stuck`, `outbox published`, `rabbitmq unavailable; outbox rows wait`, `outbox publish failed; will retry`;
  monolith - `trip-events consumer started`, `trip event consumed` (`result: stored | duplicate`), `malformed trip event dropped`.
  Good metrics / alerts: sagas not in a terminal state; sagas at the attempt limit; unpublished outbox
  rows and the age of the oldest; queue depth of `monolith.trip-events` (RabbitMQ exposes it).

## 11. Known limitations (honest list)

1. **A saga that hits 20 attempts is only logged.** No alert, no admin screen.
2. **Cancel during an in-flight completion ends correct but noisy** (charge then refund). Could check
   the trip is still `enroute` before settling, or block cancel while a saga is in flight.
3. **A permanent settle error (4xx) is retried like a transient one** until the attempt limit.
4. **Dead code left on purpose for one release:** `monolith.emitEvent` in Trips and
   `POST /internal/events` in the monolith are no longer called. Remove once everyone has merged.
5. **No dead-letter queue.** A malformed message is logged and dropped. Fine for two event types
   we produce ourselves; a DLQ would be the next step.
6. **`consumed_messages` grows forever.** It needs a retention job (e.g. delete ids older than a
   few days - longer than any redelivery can take).
7. **`consumed_messages` is created by the consumer at start**, not in the monolith's schema
   bootstrap. Move it there if the monolith gets real migrations.
8. **When the broker is unreachable, `attempts` on outbox rows is not increased** (the failure is
   on connect, not on a row); the log line is the evidence. `attempts` counts per-row publish failures.
9. **Ordering is per Trips outbox only.** Fine today (one producer); several Trips replicas would
   need a lock on the relay (e.g. `SELECT ... FOR UPDATE SKIP LOCKED`).
10. **The outage scripts are PowerShell.** Teammates on macOS/Linux: `pwsh` (`brew install powershell`)
    or port to bash for the week-14 `scripts/beat*.sh`.
