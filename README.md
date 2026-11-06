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
| Keycloak admin console | http://localhost:8081 |
| RabbitMQ management | http://localhost:15672 |

Reset to first boot: `docker compose down -v`

## Seeded logins

TODO: copy from the monolith's README.

## Demo scripts

TODO (week 14): `scripts/beat1-happy-path.sh` ... `scripts/beat4-find-the-trace.sh`, each with expected output.

## Layout

```
gateway/nginx.conf     routing rules (strangler fig)
monolith/              bangkok-ride as given
services/trips/        seam 1 - Trips
services/payments/     seam 2 - Payments + Wallet
docs/                  dossier and evidence
```
