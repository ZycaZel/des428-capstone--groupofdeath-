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

## Seeded logins

Password for all: `RideHail-2026!`

| Role | Email |
|---|---|
| Rider | `nong@example.com` (also `somchai@`, `aom@`) |
| Driver | `kiat@example.com` (also `preecha@`, `wanchai@`) |
| Admin | `admin@example.com` |

## Tests

```bash
docker compose run --rm e2e-test         # the whole system through the gateway
docker compose run --rm pricing-test     # Pricing service, black-box over HTTP
docker compose run --rm trips-test       # Trips service end-to-end (with the monolith + Pricing)
docker compose run --rm monolith-test    # the monolith's own suite (prices trips through Pricing)
```

## Demo scripts

TODO (week 14): `scripts/beat1-happy-path.sh` ... `scripts/beat4-find-the-trace.sh`, each with expected output.

## Layout

```
gateway/nginx.conf     routing rules (strangler fig)
monolith/              bangkok-ride (accounts, drivers, wallet, payments, ratings, notifications, admin, web pages)
services/trips/        seam 1 - Trips (trip lifecycle, bidding, scheduled rides)
tests/e2e/             whole-system tests through the gateway
services/pricing/      seam 2 - Pricing (extracted first)
docs/                  dossier and evidence
```
