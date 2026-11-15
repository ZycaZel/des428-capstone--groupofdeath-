# 006 - One request can be followed across the seams; the seams are guarded by contracts (Area E: Observe and ship)

Status: **done** (code, tests, demo script, CI).
Owner: Area E.

| Stage | What | Commit |
|---|---|---|
| 1 | Add Jaeger, Prometheus and Grafana to compose | 1603aa7 |
| 2 | OpenTelemetry tracing and `trace_id` in logs, Pricing service | 38b7034 |
| 3 | OpenTelemetry tracing and `trace_id` in logs, Trips service (joins seam 2) | 8195bc3 |
| 4 | OpenTelemetry tracing and `trace_id` in logs, monolith (joins seam 1) | 579147f |
| 5 | Grafana dashboard (provisioned) | fe35881 |
| 6 | `scripts/beat4-find-the-trace.sh` | cdb1eec |
| 7a | Pact consumer tests, one per new boundary | 0abecb9 |
| 7b | Pact provider verification against the real services | 49bd0e5 |
| 8 | README section + OWNERS row | f8bfcf5, ae40df7 |
| 9 | GitHub Actions `ci.yml`, run locally under `act` | 5605c4a |
| 10 | Pact consumer tests collapsed into one `docker compose run --rm pact` (course brief requires a single command); `pact-consumer` in `ci.yml` updated to match | (this commit) |

## What we protect

One request that crosses monolith -> trips -> pricing can be found again as a single trace, and the two
new boundaries (monolith -> Trips, Trips -> Pricing) each have a contract that is checked against the
real service.

## Facts from our own runs

- `bash scripts/beat4-find-the-trace.sh`: pass 11, fail 0 (`docs/evidence/beat4-20261112-2246.txt`).
  One trace, 3 services, 59 spans. The first poll found only 30 spans (monolith only), so the script
  waits until all 3 services are present; complete at attempt 2/20 and 3/20.
- Pact consumer tests: pass 1/0 per boundary. Provider verification: `RESULT pass 2 fail 0`
  (`docs/evidence/pact-verify-20261113-0205.txt`), and again after the merge: `RESULT pass 2 fail 0`
  (`docs/evidence/pact-verify-20261114-0120.txt`).
- CI under `act`, native arm64: pact-consumer 1:40; pact-verify 2:44 with the stack already running
  (`docs/evidence/act-pact-verify-20261113-1321.log`). On GitHub (run #5, commit a019fb9): all three
  checks green, 3m33s for the whole run. Runs #1 to #4 failed first on empty client secrets, then on a
  missing `GRAFANA_ADMIN_PASSWORD` in the CI-generated `.env`.
- Clean boot baselines after merging `origin/main` (53918a5) into this branch: pricing 15/0, trips 34/0,
  monolith 41/0, e2e 5/0 (4/1 before the merge), beat2 16/0, beat3 29/0 (27 before the merge),
  bola-scan 21/0, beat4 11/0.
- `docker compose run --rm pact` (both boundaries, one command): monolith -> Trips pass 1/0, Trips ->
  Pricing pass 1/0, exit code 0. Re-ran pricing-test, trips-test and monolith-test with the full stack
  already up: still 15/0, 34/0, 41/0 - unchanged by the new `pact` compose service.

## Decisions taken on the way (be ready to explain each)

1. **OTLP/HTTP straight to Jaeger, no otel-collector.** Each service exports its own spans to Jaeger.
   We have three services and nothing that needs a collector (no filtering, no sampling, no second
   backend), so a collector would be one more container to run and explain. The cost: changing the
   backend means editing the config of all three services, and there is no central place to buffer or
   retry spans. We did not measure a collector's RAM, so we do not claim a saving.
2. **Poll until the trace is complete, not just found.** Jaeger receives spans in batches; we saw a real
   partial trace (30 spans, monolith only) before the other services arrived.
3. **Pact V3 consumer tests that call the real `findTrip()` / `locate()`, verified against the real
   services.** A mock can only agree with itself. Replaying the contract against the real Trips
   exposed a wrong assumption of ours: we had written the contract around "trip 7001 is completed
   with a driver", and that was not true. A mock would never have shown it. The provider state now
   creates a trip in status `requested` through Trips' real API. The cost: each verify run creates
   one real trip, the verifier signs in as the `monolith` Keycloak client, and the contract covers
   the `driver_id` null case only.
4. **Contracts live in `pact/`, not `test/`.** `node --test` scans any directory named `test/`, and
   putting them there moved the baselines 41 -> 42 and 34 -> 35.
5. **Provider states create real data.** The state "a trip in status requested exists" goes through
   Trips' real API with a rider token. Our first guess, "trip 7001 is completed with a driver", was wrong.
6. **The monolith contract covers the `driver_id` null case only.** Pact V3 has no "integer or null"
   matcher.
7. **`ci.yml` writes a CI-only `.env` only if none exists** (`[ -f .env ]`), so `act --bind` can never
   overwrite a real one. Compose `${VAR:?}` fails hard on a missing variable, hence the placeholders.
8. **`act` runs on native arm64.** `--container-architecture linux/amd64` failed at Set up Node on this
   Mac (observed, no log kept).
9. **Both Pact consumer boundaries run from one `docker compose run --rm pact`.** The course brief
   requires a single command. The `pact` service bind-mounts `monolith/` and `services/trips/` (same
   technique as `scripts/pact-verify.sh`'s own `docker run -v`, not a built image) and runs
   `npm ci && npm run test:pact` in each with `set -e`, so either boundary failing fails the whole
   command. No real service is needed (Pact's own mock stands in for the provider), so there is no
   `depends_on`; `profiles: ["pact"]` keeps a plain `docker compose up` from ever starting it.
   `ci.yml`'s `pact-consumer` job runs the same command instead of its own matrix + `setup-node`.
   `docker compose run` validates every `${VAR:?}` in the whole file, so even the `pact` service
   needs a `.env` on a fresh checkout: `cp .env.example .env` locally, and CI writes one with the
   same only-if-missing step that `pact-verify` uses (we saw `run --rm pact` fail without it, on
   `MONOLITH_CLIENT_SECRET` first). Cost: each run does `npm ci` in both folders, so the first run
   on a fresh machine needs network access.

## Open

- Jaeger keeps traces in memory; they are lost on restart.
- The monolith has no DB spans; the gateway is not on the dashboard; amqplib is not instrumented.
- No otel-collector (RAM not measured).
- `@opentelemetry/exporter-prometheus` (and `sdk-node`, which pulls it in) carry
  GHSA-q7rr-3cgh-j5r3 (high): a malformed HTTP request can crash the process. Accepted: port 9464 is
  not published to the host (checked), so it is reachable only inside the Docker network. We did not
  try to trigger the crash. The 4 other `@opentelemetry/*` moderate findings have no advisory of
  their own (they depend on another vulnerable package); we did not trace which.
- `npm audit --omit=dev`, monolith: 37 (1 critical, 9 high, 24 moderate, 3 low); `main` at 859f645: 11.
  Trips: 35 (8 high, 24 moderate, 3 low); not compared to main. Of the 10 directly vulnerable
  packages in the monolith, 6 are the `@opentelemetry/*` packages Area E added; `express`, `zod` and
  `uuid` are unchanged from main. `main` is not a clean baseline: this branch also carries
  dependencies from other areas (`jose`, `amqplib`), so the +26 is not all ours. Including dev
  dependencies the monolith is 42 (14 high); the extra 5 high were not isolated, Pact is the only
  devDependency we added. The image installs with `--omit=dev`. We did not upgrade OpenTelemetry
  before the demo, to keep the traces that beat 4 verified.
- The verifier impersonates the `monolith` Keycloak client, and every `pact-verify` run creates one real
  trip.
- trips-test showed 28/6 after two pact-verify runs on a long-lived DB; a clean boot gave 34/0. The cause
  was not isolated.
- On GitHub, `pact-verify` uses throwaway client secrets generated per run (masked in the log) unless the
  repo defines `MONOLITH_CLIENT_SECRET` and `TRIPS_CLIENT_SECRET`; it does not exercise real ones.

## How this was built

Code was written with help from an AI assistant (Claude). Every test result, number and evidence file
above comes from our own runs.
