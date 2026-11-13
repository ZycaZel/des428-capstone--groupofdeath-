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
| `bash scripts/beat2-failure-recovery.sh` | the settlement call survives three injected failures (reply lost after the write, reply slower than the timeout, settlements down for 8 s): each trip completes and the driver is credited once | last line `RESULT  pass 16  fail 0` (about 40 s). Saved runs: `docs/evidence/beat2-*.txt` |
| `bash scripts/beat3-auth-rejection.sh` | every service refuses bad tokens itself: no token, tampered signature, HS256 forgery, a real expired token, wrong audience, a user token on `/internal`, another rider's trip | last line `RESULT  pass 29  fail 0` (about 40 s: it waits for a real token to expire). Saved runs: `docs/evidence/beat3-*.txt` |
| `bash scripts/bola-scan.sh` | every route that takes an object id, called by a user who does not own the object: refused, nothing leaked, nothing changed | last line `RESULT  pass 21  fail 0` (about 30 s) |

TODO (week 14): `scripts/beat1-happy-path.sh`, `scripts/beat4-find-the-trace.sh`, each with expected output.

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
