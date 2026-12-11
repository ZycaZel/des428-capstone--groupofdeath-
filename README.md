# des428-capstone-<team-name> - Bangkok Ride migration

## Run it

```bash
cp .env.example .env      # first time only, then edit the values
docker compose up --build
```

| What | Where |
|---|---|
| The app (through the gateway) | http://localhost:8080 |
| Gateway health | http://localhost:8080/gateway/health |
| A fare quote (served by the Pricing service) | http://localhost:8080/pricing/quote?pickup_lat=13.7367&pickup_lng=100.5626&dropoff_lat=13.7278&dropoff_lng=100.5341 |
| Keycloak admin console | http://localhost:8081 |
| RabbitMQ management | http://localhost:15672 |

Reset to first boot: `docker compose down -v`

`.env` holds two Keycloak client secrets, `MONOLITH_CLIENT_SECRET` and `TRIPS_CLIENT_SECRET`. They can
be any long random strings (for example `openssl rand -hex 24`): Keycloak imports the realm at boot and
fills them in, and the services read the same values. After changing them, run `docker compose down`
and start again so Keycloak re-imports the realm. Real values never go in `.env.example` or a commit.

## Seeded logins

Password for all: `RideHail-2026!`

| Role | Email |
|---|---|
| Rider | `nong@example.com` (also `somchai@`, `aom@`) |
| Driver | `kiat@example.com` (also `preecha@`, `wanchai@`) |
| Admin | `admin@example.com` |

These users live in Keycloak (realm `bangkok-ride`) as well as in the monolith. Signing in returns
Keycloak tokens: `token` (5-minute access token), `refresh_token` and `expires_in`. To try the API yourself:

```bash
TOKEN=$(curl -s -X POST localhost:8080/riders/login -H 'Content-Type: application/json' \
  -d '{"email":"nong@example.com","password":"RideHail-2026!"}' | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')
curl -s localhost:8080/trips -H "Authorization: Bearer $TOKEN"     # 200
curl -s localhost:8080/trips                                       # 401
```

After 5 minutes the token expires: sign in again, or `POST /auth/refresh` with
`{"refresh_token": "..."}`. The web pages refresh their cookie session by themselves.

## Tests

```bash
docker compose run --rm e2e-test         # the whole system through the gateway
docker compose run --rm pricing-test     # Pricing service, black-box over HTTP
docker compose run --rm trips-test       # Trips service end-to-end (with the monolith + Pricing)
docker compose run --rm monolith-test    # the monolith's own suite (prices trips through Pricing)
```

## Demo scripts

| Script | Shows | Expected |
|---|---|---|
| `bash scripts/beat1-happy-path.sh` | one instant trip and one bidding trip, request by request, each step printing the path it takes: gateway -> Pricing (quote), gateway -> Trips -> Pricing (locate, fare), Trips -> monolith (driver check, settlement), monolith -> Trips (payment, rating checks), Trips outbox -> RabbitMQ -> monolith (losing bidder told), Keycloak (issuer of every token). `PAUSE=1` waits for Enter after each step, for narrating | last line `RESULT  pass 28  fail 0` (about 20 s). Saved runs: `docs/evidence/beat1-*.txt` |
| `bash scripts/beat2-failure-recovery.sh` | the settlement call survives three injected failures (reply lost after the write, reply slower than the timeout, settlements down for 8 s): each trip completes and the driver is credited once | last line `RESULT  pass 16  fail 0` (about 40 s). Saved runs: `docs/evidence/beat2-*.txt` |
| `bash scripts/beat3-auth-rejection.sh` | every service refuses bad tokens itself: no token, tampered signature, HS256 forgery, a real expired token, wrong audience, a user token on `/internal`, another rider's trip | last line `RESULT  pass 29  fail 0` (about 40 s: it waits for a real token to expire). Saved runs: `docs/evidence/beat3-*.txt` |
| `bash scripts/bola-scan.sh` | every route that takes an object id, called by a user who does not own the object: refused, nothing leaked, nothing changed | last line `RESULT  pass 21  fail 0` (about 30 s) |
| `bash scripts/beat4-find-the-trace.sh` | fires one request through the gateway, then finds that same request as one trace in Jaeger, spanning monolith -> Trips -> Pricing (both seams) | last line `RESULT  pass 11  fail 0`. Saved runs: `docs/evidence/beat4-*.txt` |

## Security (Area B)

Every service checks the Keycloak token itself (RS256, public keys from JWKS): nothing trusts the
gateway or the Docker network. Details and reasons: [ADR 004](docs/decisions/004-keycloak-identity.md).

| Who calls | With what token | Checked by |
|---|---|---|
| a rider, driver or admin | Keycloak access token from signing in at the monolith (browsers also get a refresh cookie) | monolith and Trips; Trips also checks ownership (only a trip's participants) |
| the monolith -> Trips / Pricing `/internal` | its own client-credentials token (client `monolith`) | Trips, Pricing |
| Trips -> monolith / Pricing `/internal` | its own client-credentials token (client `trips-service`) | monolith, Pricing |
| anyone -> `/internal/...` through the gateway | - | nginx answers 404 |

A bad, expired or wrong-audience token gets 401; a user's token on `/internal`, or a service that is not
on the allow-list, gets 403. Tokens and passwords are redacted from the logs. Every route that takes an object id refuses users who do not own the object
(`scripts/bola-scan.sh`); the public ratings show the reputation, not the trips or people behind it.
Session cookies are `HttpOnly` and `SameSite=Lax`; `COOKIE_SECURE` is `false` in docker-compose
(plain http) - set it to `true` behind TLS.

Changing the realm: make the change in the Keycloak console, then run `./scripts/keycloak-export.sh`.
It writes `keycloak/bangkok-ride-realm.json` without signing keys, with `${...}` placeholders instead of
client secrets, and without users created by test runs (`KEEP_ALL_USERS=1` keeps a new seed user).
Commit that file; never commit `.env`.

## Resilience (Area D)

The settlement call (Trips -> monolith) has a 2 s timeout, up to 3 attempts with exponential backoff
and full jitter, and an `Idempotency-Key`, so a retried payment is saved once. Fault switches on the
monolith (`ENABLE_FAULT_SWITCHES`, demo only) inject a lost reply, a slow reply and an outage; beat 2
shows each one survived. The bid-place vs bid-accept race is fixed with a row share-lock.
Details: [ADR 005](docs/decisions/005-survive-failure.md).

## Observability (Area E)

Structured logs carry a `trace_id` alongside the existing `requestId`; one request through the
monolith's web UI produces one Jaeger trace spanning both seams (monolith -> Trips -> Pricing); a
Grafana dashboard shows request rate, error rate and p50/p95 latency per service; one Pact
consumer-driven contract test covers each new boundary.

| What | Where |
|---|---|
| Jaeger UI (traces) | http://localhost:16686 |
| Prometheus UI (metrics) | http://localhost:9090 |
| Grafana (dashboards) | http://localhost:3000 |

All three start with the normal `docker compose up --build` - no separate command. Grafana needs a
login: `admin` / `GRAFANA_ADMIN_PASSWORD` (from `.env`). The "Bangkok Ride - Golden Signals"
dashboard is provisioned from a file, not clicked together, so a clean boot reproduces it every time.

Finding a trace:

```bash
bash scripts/beat4-find-the-trace.sh
# keep the evidence:
bash scripts/beat4-find-the-trace.sh | tee docs/evidence/beat4-$(date +%Y%m%d-%H%M).txt
```

### Pact contract tests

One consumer-driven contract per new boundary (monolith -> Trips, Trips -> Pricing), calling the
REAL client code (`clients/trips.js`'s `findTrip`, `clients/pricing.js`'s `locate`) against Pact's
mock server - not a hand-written fetch. Both boundaries run with one command, in the `pact`
compose service (`profiles: ["pact"]`, so a normal `docker compose up` never starts it). Needs
`.env` (`cp .env.example .env` from "Run it" above, if you haven't already) even though the
`pact` service itself reads none of it - `docker compose run` validates every `${VAR:?}` in the
whole compose file before starting anything, same as `up`:

```bash
docker compose run --rm pact
```

This writes its contracts to `monolith/pacts/` / `services/trips/pacts/` (gitignored); each
`test:pact` script deletes any previous contract file first, since Pact merges interactions into
an existing file rather than replacing it.

Provider verification replays both contracts against the REAL, running Trips and Pricing - not a
mock - with a real Keycloak token:

```bash
bash scripts/pact-verify.sh
```

This brings up only `trips`, `trips-db`, `pricing`, `pricing-db` and `keycloak` (never the full
stack, never gateway or monolith), and stops those five again automatically when it finishes.

**Warning**: verifying the monolith -> Trips boundary creates one real trip every run, through
Trips' own API. Run a clean boot (`docker compose down -v && up -d --build`) before running any
baseline test suite afterward - two `pact-verify.sh` runs against the same long-lived `trips-db`
left `trips-test` at `28/6` instead of its usual `34/0` (count-sensitive assertions, off by one);
a clean boot restored it.

### CI

`.github/workflows/ci.yml` runs two jobs: `pact-consumer` (`docker compose run --rm pact` above -
the mocked consumer tests themselves need no secrets, but the `.env` `docker compose run` requires
is written the same way `pact-verify` writes its own, below) and `pact-verify` (regenerates both
contracts, then runs `scripts/pact-verify.sh` above).

Run locally with [`act`](https://github.com/nektos/act) - confirmed on this Mac's native arm64
(Apple Silicon); `--container-architecture linux/amd64` failed at the Set up Node step when we
tried it on this Mac (observed; no log kept), so don't pass it here:

```bash
act --secret-file .env --bind
```

`--bind` is required: `pact-verify.sh`'s `docker run -v "$PWD/scripts/pact-verify":/app` is a
sibling-container call to the host Docker daemon, and without `--bind` that `$PWD` has no
counterpart on the host.

Neither job needs GitHub Secrets. If `MONOLITH_CLIENT_SECRET` and `TRIPS_CLIENT_SECRET` are set as
repo Secrets each workflow's `.env`-writing step uses them; if not, it generates throwaway random
values for that run (`openssl rand -hex 24`) and masks them in the log. A local `act --bind` run
skips this step if `.env` already exists (the workflow only writes one if none exists, never
overwriting an existing one).
On GitHub (run #5, commit `a019fb9`) all three checks passed, 3m 33s for the whole run; runs #1 to #4
failed first on the missing client secrets, then on a missing `GRAFANA_ADMIN_PASSWORD`, both fixed.

Evidence from a local `act` run: `docs/evidence/act-pact-verify-20261113-1321.log`. The
`Bearer test-service-token` lines in it are the consumer tests' hardcoded fake token
(`FAKE_TOKEN` in `monolith/pact/trips-consumer.pact.js` / `services/trips/pact/pricing-consumer.pact.js`),
not a real credential.

Details: [ADR 006](docs/decisions/006-observability.md).

## Layout

```
gateway/nginx.conf     routing rules (strangler fig)
monolith/              bangkok-ride (accounts, drivers, wallet, payments, ratings, notifications, admin, web pages)
services/trips/        seam 1 - Trips (trip lifecycle, bidding, scheduled rides)
tests/e2e/             whole-system tests through the gateway
services/pricing/      seam 2 - Pricing (extracted first)
docs/                  dossier and evidence
keycloak/              realm bangkok-ride: clients, mappers, seed users (no keys, no secrets)
scripts/               demo scripts, measurement, realm export
```
