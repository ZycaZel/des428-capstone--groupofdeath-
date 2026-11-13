#!/usr/bin/env bash
# Area E, Stage B: Pact PROVIDER verification for both boundaries
# (monolith -> Trips, Trips -> Pricing).
#
# Replays each contract Stage A's consumer tests generated (monolith/pacts/monolith-trips.json,
# services/trips/pacts/trips-pricing.json) against the REAL, running Trips and Pricing services -
# not a mock. This is where auth becomes real: the request actually reaches Area B's
# requireServiceToken middleware, so a real Keycloak service token is minted and injected.
#
# Scope on purpose: brings up ONLY trips, trips-db, pricing, pricing-db, keycloak - not the full
# 11-service stack. --no-deps so compose does not also pull in jaeger/rabbitmq as a side effect of
# trips' own depends_on graph; trips/pricing already tolerate both being absent (their own
# boot-time waitForDb() retries on the DB, and the outbox relay/OTel exporter already degrade
# gracefully without rabbitmq/jaeger - proved in Area C and Area E's own earlier steps).
#
# Reaches the services over the EXISTING Docker Compose network by service name
# (trips:3001, pricing:3003, keycloak:8081), discovered dynamically rather than guessed from the
# project directory name. No new host port is published for this.
#
# Run from the repo root (stack may be up or down - this brings up only what it needs):
#   bash scripts/pact-verify.sh
set -u
cd "$(dirname "$0")/.."

SUBSET="trips trips-db pricing pricing-db keycloak"
PASS=0; FAIL=0

# Always stop these 5 on the way out - pass, fail, or an early error exit - so nothing is left
# running and holding RAM (the brief's 8 GB budget). `stop`, not `down`: keeps containers +
# volumes for a quick restart next time, without the memory cost of them staying up.
cleanup() {
  echo; echo "== stopping $SUBSET (freeing RAM, not touching volumes)"
  docker compose stop $SUBSET >/dev/null 2>&1
}
trap cleanup EXIT

# Same pattern as scripts/beat3-auth-rejection.sh: read ONE value out of .env, never echo it,
# never write it to a file. .env itself is never read or printed by anything else in this script.
envval() { grep "^$1=" .env | head -1 | cut -d= -f2-; }

echo "Pact Stage B - provider verification   $(date '+%Y-%m-%d %H:%M:%S')   commit $(git rev-parse --short HEAD)"

echo; echo "== bringing up only: $SUBSET"
docker compose up -d --no-deps $SUBSET
echo "   (gateway/monolith/rabbitmq/jaeger/prometheus/grafana deliberately NOT started)"

echo; echo "== waiting for trips and pricing to report healthy (their own Dockerfile healthchecks)"
for svc in trips pricing; do
  cid=$(docker compose ps -q "$svc")
  if [ -z "$cid" ]; then
    echo "ERROR: $svc has no container - did 'docker compose up' above fail?"
    exit 2
  fi
  ok=""
  for attempt in $(seq 1 30); do
    STATUS=$(docker inspect --format '{{.State.Health.Status}}' "$cid" 2>/dev/null)
    if [ "$STATUS" = "healthy" ]; then ok=1; break; fi
    sleep 1
  done
  if [ -z "$ok" ]; then
    echo "ERROR: $svc did not become healthy within 30s (last status: '$STATUS'). Is .env set up?"
    exit 2
  fi
  echo "  $svc healthy"
done

# Discover the ACTUAL compose network name rather than guessing a project-name-derived one - this
# must keep working regardless of what directory the repo happens to be checked out into.
NETWORK=$(docker inspect "$(docker compose ps -q trips)" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')
if [ -z "$NETWORK" ]; then
  echo "ERROR: could not determine the Docker Compose network trips is attached to."
  exit 2
fi
echo "  compose network: $NETWORK"

echo; echo "== minting real service tokens from Keycloak (same recipe as scripts/beat3-auth-rejection.sh)"
MONO_SECRET=$(envval MONOLITH_CLIENT_SECRET)
TRIPS_SECRET=$(envval TRIPS_CLIENT_SECRET)
if [ -z "$MONO_SECRET" ] || [ -z "$TRIPS_SECRET" ]; then
  echo "ERROR: could not read client secrets from .env - has it been set up? (see .env.example)"
  exit 2
fi

# The "trips" boundary's state handler (verify.js: createRequestedTrip) needs to create a real
# trip through Trips' own API as a real rider - which needs a rider LOGIN, not a service token.
# Rider login normally goes through the monolith's /riders/login, which isn't available here (no
# monolith in this subset - see the file header). Reproduces the monolith's OWN mechanism instead
# (monolith/src/clients/keycloak.js: passwordGrant, authenticated as the "monolith" client),
# reaching only Keycloak - MONO_SECRET above is reused for this, not a new secret. Seeded rider
# email/password: the same "nong@example.com" + seed password scripts/beat3-auth-rejection.sh
# already logs in as (its rider_login()), kept in shell variables only, never written to a file.
RIDER_EMAIL="nong@example.com"
RIDER_PASSWORD="RideHail-2026$(printf '\041')"

# node:20-slim (already used everywhere else in this project) over the compose network, so
# "keycloak" resolves by its service name. Retries: on a cold boot Keycloak (a JVM app with no
# declared Docker healthcheck of its own) can still be starting even after trips/pricing report
# healthy, since neither depends_on it.
mint_token() {   # client_id client_secret -> access_token on stdout (caller must not echo it)
  local id=$1 secret=$2
  for attempt in $(seq 1 15); do
    token=$(docker run --rm --network "$NETWORK" node:20-slim node -e '
      const [id, secret] = process.argv.slice(1);
      fetch("http://keycloak:8081/realms/bangkok-ride/protocol/openid-connect/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
      }).then((r) => r.json()).then((j) => process.stdout.write(j.access_token || "")).catch(() => {});
    ' "$id" "$secret" 2>/dev/null)
    [ -n "$token" ] && { echo "$token"; return 0; }
    sleep 2
  done
  echo ""
  return 1
}

# Boundary 1 (monolith -> Trips): Trips checks the MONOLITH's own service identity.
MONO_TOKEN=$(mint_token monolith "$MONO_SECRET")
# Boundary 2 (Trips -> Pricing): Pricing checks TRIPS' own service identity.
TRIPS_TOKEN=$(mint_token trips-service "$TRIPS_SECRET")
if [ -z "$MONO_TOKEN" ] || [ -z "$TRIPS_TOKEN" ]; then
  echo "ERROR: could not mint one or both service tokens - is Keycloak up and the realm imported?"
  exit 2
fi
echo "  tokens minted (not shown)"

verify_boundary() {   # label provider_name contract_relpath token [extra_docker_env_args...]
  local label=$1 providerName=$2 contractPath=$3 token=$4
  shift 4
  echo; echo "== verifying: $label"
  docker run --rm --network "$NETWORK" \
    -v "$PWD/scripts/pact-verify":/app \
    -v "$PWD/$contractPath":/pact/contract.json:ro \
    -w /app \
    -e PACT_SERVICE_TOKEN="$token" \
    -e LOG_LEVEL=WARN \
    -e PACT_DO_NOT_TRACK="true" \
    "$@" \
    node:20-slim sh -c "npm install --silent && node verify.js $providerName /pact/contract.json"
  if [ $? -eq 0 ]; then
    PASS=$((PASS+1)); echo "PASS $label"
  else
    FAIL=$((FAIL+1)); echo "FAIL $label"
  fi
}

verify_boundary "monolith -> Trips (GET /internal/trips/:id)" trips monolith/pacts/monolith-trips.json "$MONO_TOKEN" \
  -e PACT_MONOLITH_CLIENT_SECRET="$MONO_SECRET" \
  -e PACT_RIDER_EMAIL="$RIDER_EMAIL" \
  -e PACT_RIDER_PASSWORD="$RIDER_PASSWORD"
verify_boundary "Trips -> Pricing (POST /internal/locate)" pricing services/trips/pacts/trips-pricing.json "$TRIPS_TOKEN"

unset MONO_SECRET TRIPS_SECRET MONO_TOKEN TRIPS_TOKEN RIDER_PASSWORD   # never written to a file

echo; echo "RESULT  pass $PASS  fail $FAIL"
[ "$FAIL" -eq 0 ]
