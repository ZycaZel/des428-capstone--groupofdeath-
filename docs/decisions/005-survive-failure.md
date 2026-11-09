# 005 - The settlement call survives failure; one race fixed (Area D: Survive failure)

Status: **done** (code, tests, demo script); four-part defence still to be written by the owner.
Owner: Area D.

| Stage | What | Commit |
|---|---|---|
| 1 | Trips' HTTP client: retries with exponential backoff + full jitter, only for calls safe to repeat; `Idempotency-Key` on settle and refund; monolith settlements honour the key | ba6ae01 |
| 2 | Three fault switches on `/internal/settlements` (lost reply, slow reply, down for a window), each survived | 8dd0d43 |
| 3 | `scripts/beat2-failure-recovery.sh`: each fault on a real trip through the gateway | 4630cef |
| 4 | Race test for bid-place vs bid-accept, committed while it FAILS | ebc0fbe |
| 5 | The race fixed: check + insert in one transaction, trip row `FOR SHARE` | 2752f59 |

## The call we protect: Trips -> monolith `POST /internal/settlements`

It moves money (charge the rider, credit the driver). A retry that saves twice charges twice.

| Rule (in `services/trips/src/clients/http.js`) | Why |
|---|---|
| Timeout 2 s per attempt (`HTTP_TIMEOUT_MS`) | a slow service must not hold the caller forever |
| Retry only when the outcome is unknown: the call threw (refused, reset, our timeout) or 502/503/504 | asking again could change the answer |
| Never retry other 4xx, never 401 (Area B fetches a fresh token instead) | asking again gets the same answer |
| Retry only GET, or a write that carries an `Idempotency-Key` | the other side must be able to recognise the repeat |
| 3 attempts, wait = random(0, 100 ms x 2^(n-1)) (full jitter) | exponential: room to recover; random: retries do not arrive together |
| The same key on every attempt: `settlement:<tripId>`, `refund:<tripId>` | a new key per attempt would look like a new payment |
| Worst case about 6.3 s, under the saga's 10 s sweep (ADR 003 section 5) | the inner retry finishes before the outer one starts |

On the monolith side the settlement runs under `withIdempotency` (the inherited helper), scoped to the
calling service from its Area B token: a repeat replays the first answer (`Idempotent-Replayed: true`).
The older guard (one charge per trip id) stays as a second line. Events and cancellations carry no
key, so they are not retried: a repeated event would notify twice.

## The fault switches (`monolith/src/internal/faults.js`)

Only with `ENABLE_FAULT_SWITCHES=true`; hidden by nginx (404) and behind the trips-service token, like
every `/internal` route. A per-trip counter of real writes proves "saved once".

| Switch | What happens | Why the system survives |
|---|---|---|
| `lost-reply` | settlement saved, then the connection is dropped | Trips cannot tell, retries with the same key, gets the first answer back |
| `slow-reply` | settlement saved, the answer held 2.6 s (> 2 s timeout) | Trips times out, retries with the same key, gets the first answer back |
| `down` | 503 for a time window, nothing saved | in-call retries give up; the completion saga's sweep (Area C) settles it after the window |

## The race (`placeBid` in Trips)

The README names the bid-accept race and guards accept-vs-withdraw. Placing a bid was not guarded:
`placeBid` read "status = bidding" and inserted the bid in two separate steps. A bid accepted in
between left the new bid `pending` on a matched trip, and its driver was never told he lost.

Fix: one transaction, `SELECT ... FOR SHARE` on the trip row from the check until the commit. The
accept is an UPDATE on that row, so either it waits for the insert (and rejects the new bid with the
other losers) or the bid waits for it (and gets 409). SHARE, not UPDATE: drivers bidding at the same
time do not queue behind each other. The approval check is a network call and stays outside the
transaction (ADR 002 decision 2).

The gap is a few milliseconds, so the test widens it with a hook (`/internal/faults/bid-race-window`,
300 ms, only with `ENABLE_FAULT_SWITCHES`). The hook only widens a gap that already exists: with the
same 300 ms the test fails before the fix and passes after it.

## Facts from our own runs

- `bash scripts/beat2-failure-recovery.sh`: pass 16, fail 0 (`docs/evidence/beat2-*.txt`).
  lost-reply: 200, driver credited 10191 once. slow-reply: 200 after 2129 ms, credited once.
  down 8 s: 503 and nothing saved; trip completed by the saga sweep 15 s after the failed request,
  with no retry by hand; credited once.
- Race test, same 300 ms window: before the fix trips 33 pass / 1 fail, B's bid answered 201 and stayed
  `pending` (`docs/evidence/area-d-race-before.txt`); after the fix 34/0 (`area-d-race-after.txt`).
- Clean boot after all of Area D: pricing 15/0, trips 34/0, monolith 41/0, e2e 4/1 (browser journey,
  there before), beat3 27/0, beat2 16/0.

## Decisions taken on the way (be ready to explain each)

1. **Retry only what is safe to repeat.** GET, or a write with an Idempotency-Key. A POST without a key
   is sent once.
2. **Retry only when the outcome is unknown.** A 4xx answer is a real answer; retrying it wastes time.
3. **Full jitter**, not a fixed wait: many Trips requests failing together must not all come back together.
4. **Inner retries stay short** (about 6 s) because the saga's sweep is the outer retry (10 s).
5. **Reuse the inherited `withIdempotency`**, scoped to the calling service, instead of a new mechanism.
6. **Fault switches live in the monolith, on the real endpoint**, so the demo exercises the real code
   path, not a mock.
7. **Prove the race before fixing it**: the failing test is its own commit.
8. **`FOR SHARE`, not `FOR UPDATE`**, and no network call inside the transaction.

## Open

- Trips -> Pricing `POST /internal/locate` and `/internal/fare` are reads in effect but are POSTs
  without a key, so they are not retried.
- The monolith -> Trips client has a timeout but no retries.
- `ENABLE_FAULT_SWITCHES` is on in `docker-compose.yml` for the demo. The routes are hidden by nginx
  and need a service token, but a production deployment would leave the flag off.
- Found on the way: `ENABLE_TEST_RESET` defaults to `false` in compose, so the Trips tests'
  `/internal/test/reset` call answers 404 and resets nothing.

## How this was built

Code was written with help from an AI assistant (Claude). Every test result, number and evidence file
above comes from our own runs; the four-part defence below is written by the owner.

## Four-part defence (write this yourself, in your own words)

- **Claim:**
- **Alternative we rejected (stated fairly):**
- **Evidence from our own runs that would read differently under that alternative:**
- **Tradeoff we accept:**
