#!/usr/bin/env bash
# Beat 1 (Area A): the happy path, request by request, across every boundary.
#   Part 1  an instant premium trip: quote -> request -> accept -> start -> complete -> money ->
#           payment -> rating -> notification -> lifecycle log in Trips' own database
#   Part 2  a bidding trip: two drivers bid, the rider accepts one, and the loser is told through
#           the Trips outbox -> RabbitMQ -> monolith consumer
# Each step prints the request, the path it takes through the system, and a PASS/FAIL check.
# Run from the repo root with the stack up:   bash scripts/beat1-happy-path.sh
# For the recorded demo (waits for Enter after each step, so you can narrate it):
#                                             PAUSE=1 bash scripts/beat1-happy-path.sh
# Keep the evidence:   bash scripts/beat1-happy-path.sh | tee docs/evidence/beat1-$(date +%Y%m%d-%H%M).txt
set -u
cd "$(dirname "$0")/.."

envval() { grep "^$1=" .env | head -1 | cut -d= -f2- | tr -d '\r'; }
GW=http://localhost:8080
KC=http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/token
RMQ=http://localhost:15672/api/queues/%2F/monolith.trip-events
SEED_PW="RideHail-2026$(printf '\041')"   # seed users' password (see README)
PAUSE=${PAUSE:-0}
PASS=0; FAIL=0

# Windows note: python3 there is a Windows program. It cannot open Git Bash paths such as /tmp/...
# (so files reach it on stdin) and it ends lines with \r (so py strips them).
py() { python3 "$@" | tr -d '\r'; }
jget() { py -c "import sys,json; d=json.load(sys.stdin); print($1)" < /tmp/beat1.body 2>/dev/null; }
api() {   # METHOD PATH TOKEN [JSON]  -> sets CODE and REQ_ID, body in /tmp/beat1.body
  local args=(-s -o /tmp/beat1.body -D /tmp/beat1.head -w "%{http_code}" -X "$1")
  [ -n "$3" ] && args+=(-H "Authorization: Bearer $3")
  [ -n "${4:-}" ] && args+=(-H 'Content-Type: application/json' -d "$4")
  CODE=$(curl "${args[@]}" "$GW$2")
  REQ_ID=$(grep -i '^x-request-id:' /tmp/beat1.head | tail -1 | tr -d '\r' | cut -d' ' -f2)
}
check() {   # label expected actual
  local mark=FAIL
  if [ "$2" = "$3" ]; then mark=PASS; PASS=$((PASS+1)); else FAIL=$((FAIL+1)); fi
  printf "%-4s %-58s expect %-12s got %s\n" "$mark" "$1" "$2" "$3"
}
step() {   # "title" "METHOD path" "path through the system"
  echo
  printf -- "-- %-44s %s\n" "$1" "$2"
  echo "   path: $3"
}
said() { [ -n "${REQ_ID:-}" ] && echo "   X-Request-Id $REQ_ID"; pause; }
pause() { if [ "$PAUSE" = 1 ]; then read -r -p "   [Enter] next step " _; fi; }
issuer() { py -c 'import sys,json,base64; t=sys.argv[1].split(".")[1]; t+="="*(-len(t)%4); print(json.loads(base64.urlsafe_b64decode(t))["iss"])' "$1" 2>/dev/null; }
eventually() {   # seconds "python test on the body" METHOD PATH TOKEN -> 1 when the test passes
  local i
  for i in $(seq 1 "$1"); do
    api "$3" "$4" "$5"
    [ "$(jget "$2")" = True ] && { echo 1; return; }
    sleep 1
  done
  echo 0
}
rmq_published() {   # total messages published to the monolith's queue so far (RabbitMQ management API)
  curl -s -u "$(envval RABBITMQ_USER):$(envval RABBITMQ_PASSWORD)" "$RMQ" \
    | py -c 'import sys,json; print(json.load(sys.stdin).get("message_stats",{}).get("publish",0))' 2>/dev/null
}

echo "Beat 1 - happy path   $(date '+%Y-%m-%d %H:%M:%S')   commit $(git rev-parse --short HEAD)"
curl -s -o /dev/null -w "%{http_code}" "$GW/gateway/health" | grep -q 200 \
  || { echo "ERROR: the gateway does not answer /gateway/health. Is the stack up? (docker compose ps)"; exit 2; }

echo; echo "== 0. Sign in: every login goes to the monolith, which gets the token from Keycloak"
EMAIL="beat1-$(date +%s)@example.com"
step "New rider registers" "POST /riders" "client -> gateway -> monolith -> Keycloak (creates the user there too)"
api POST /riders "" "{\"email\":\"$EMAIL\",\"password\":\"Beat1Pass123\",\"name\":\"Beat One\"}"
check "rider registered" 201 "$CODE"; said
step "Rider and two drivers sign in" "POST /riders/login, /drivers/login" "client -> gateway -> monolith -> Keycloak (token)"
api POST /riders/login "" "{\"email\":\"$EMAIL\",\"password\":\"Beat1Pass123\"}"; RIDER=$(jget 'd["token"]')
api POST /drivers/login "" "{\"email\":\"kiat@example.com\",\"password\":\"$SEED_PW\"}"; KIAT=$(jget 'd["token"]')
api POST /drivers/login "" "{\"email\":\"preecha@example.com\",\"password\":\"$SEED_PW\"}"; PREECHA=$(jget 'd["token"]')
[ -n "$RIDER" ] && [ -n "$KIAT" ] && [ -n "$PREECHA" ] || { echo "ERROR: could not sign in rider/drivers"; exit 2; }
ISS=$(issuer "$RIDER")
check "rider's token was issued by Keycloak" "bangkok-ride" "${ISS##*/realms/}"
echo "   iss = $ISS"; pause

TRIP='{"pickup_addr":"Terminal 21, Sukhumvit","dropoff_addr":"Silom Complex","pickup_lat":13.7367,"pickup_lng":100.5626,"dropoff_lat":13.7278,"dropoff_lng":100.5341'

echo; echo "== 1. An instant premium trip"
step "1. Rider asks for a price" "GET /pricing/quote" "client -> gateway -> Pricing (its own Postgres: zones, vehicle types)"
api GET "/pricing/quote?pickup_lat=13.7367&pickup_lng=100.5626&dropoff_lat=13.7278&dropoff_lng=100.5341&vehicle_type=premium" ""
check "quote" 200 "$CODE"
QUOTE=$(jget 'd["fare_cents"]'); echo "   quoted fare_cents = $QUOTE"; said

step "2. Rider requests the trip" "POST /trips" "client -> gateway -> Trips -> Pricing /internal/locate (zone, vehicle type)"
api POST /trips "$RIDER" "$TRIP,\"vehicle_type\":\"premium\"}"
check "trip requested" 201 "$CODE"
check "status" requested "$(jget 'd["status"]')"
TID=$(jget 'd["id"]'); echo "   trip id = $TID (Trips' own Postgres)"; said

step "3. Driver accepts" "POST /trips/$TID/accept" "client -> gateway -> Trips -> monolith /internal/drivers/:id (approved?)"
api POST "/trips/$TID/accept" "$KIAT"
check "accepted" 200 "$CODE"
check "status" matched "$(jget 'd["status"]')"; said

step "4. Driver starts the trip" "POST /trips/$TID/start" "client -> gateway -> Trips"
api POST "/trips/$TID/start" "$KIAT"
check "started" 200 "$CODE"
check "status" enroute "$(jget 'd["status"]')"; said

api GET /drivers/me/earnings "$KIAT"; BEFORE=$(jget 'd["balance_cents"]')
step "5. Driver completes the trip" "POST /trips/$TID/complete" "client -> gateway -> Trips -> Pricing /internal/fare, then monolith /internal/settlements (saga)"
api POST "/trips/$TID/complete" "$KIAT"
check "completed" 200 "$CODE"
check "status" completed "$(jget 'd["trip"]["status"]')"
check "charged exactly what Pricing quoted (fare_cents)" "$QUOTE" "$(jget 'd["trip"]["fare_cents"]')"
check "payment amount (saved by the monolith)" "$QUOTE" "$(jget 'd["payment"]["amount_cents"]')"
EARN=$(jget 'd["driver_earning_cents"]'); PAY=$(jget 'd["payment"]["id"]')
echo "   payment id = $PAY, driver earning = $EARN"; said

step "6. Driver checks earnings" "GET /drivers/me/earnings" "client -> gateway -> monolith (wallet, its own SQLite)"
api GET /drivers/me/earnings "$KIAT"; AFTER=$(jget 'd["balance_cents"]')
check "driver credited exactly once (balance delta)" "$EARN" "$((AFTER - BEFORE))"; said

step "7. Driver opens the payment" "GET /payments/$PAY" "client -> gateway -> monolith -> Trips /internal/trips/:id (was he on it?)"
api GET "/payments/$PAY" "$KIAT"
check "driver may read the payment (Trips says he drove it)" 200 "$CODE"; said

step "8. Rider rates the driver" "POST /trips/$TID/rating" "client -> gateway (regex: rating stays in the monolith) -> monolith -> Trips"
api POST "/trips/$TID/rating" "$RIDER" '{"stars":5,"comment":"Smooth ride"}'
check "rated" 200 "$CODE"; said

step "9. Driver is notified of the payment" "GET /notifications" "client -> gateway -> monolith (outbox relay wrote it)"
check "trip.paid notification for trip $TID" 1 "$(eventually 10 "any(n.get('type')=='trip.paid' and n.get('trip_id')==$TID for n in d)" GET '/notifications?size=100' "$KIAT")"; said

step "10. The trip's lifecycle log" "GET /internal/trips/$TID/events" "monolith service token (Keycloak) -> Trips, from INSIDE the network"
SVC=$(curl -s -X POST "$KC" -d grant_type=client_credentials -d client_id=monolith \
  -d client_secret="$(envval MONOLITH_CLIENT_SECRET)" | py -c 'import sys,json; print(json.load(sys.stdin).get("access_token",""))')
EVENTS=$(docker compose exec -T trips node -e 'const [u,t]=process.argv.slice(1);fetch(u,{headers:{Authorization:"Bearer "+t}}).then(r=>r.json()).then(d=>console.log(d.map(e=>e.type).join(" "))).catch(e=>console.log("error "+e.message))' "http://trips:3001/internal/trips/$TID/events" "$SVC" | tr -d '\r')
check "events in Trips' database" "4" "$(echo "$EVENTS" | wc -w | tr -d ' ')"
echo "   $EVENTS"; pause

echo; echo "== 2. A bidding trip: the losing driver is told through RabbitMQ"
step "11. Rider opens a bidding trip" "POST /trips" "client -> gateway -> Trips -> Pricing /internal/locate"
api POST /trips "$RIDER" "$TRIP,\"ride_type\":\"bidding\",\"max_fare_cents\":20000}"
check "bidding trip opened" 201 "$CODE"
check "status" bidding "$(jget 'd["status"]')"
BID_TRIP=$(jget 'd["id"]'); echo "   trip id = $BID_TRIP"; said

step "12. Two drivers bid" "POST /trips/$BID_TRIP/bids" "client -> gateway -> Trips -> monolith /internal/drivers/:id (approved?)"
api POST "/trips/$BID_TRIP/bids" "$KIAT" '{"amount_cents":15000}'
check "kiat bids 150.00" 201 "$CODE"; WIN=$(jget 'd["id"]')
api POST "/trips/$BID_TRIP/bids" "$PREECHA" '{"amount_cents":16000}'
check "preecha bids 160.00" 201 "$CODE"; said

RMQ_BEFORE=$(rmq_published)
step "13. Rider accepts kiat's bid" "POST /trips/$BID_TRIP/bids/$WIN/accept" "client -> gateway -> Trips (+ outbox row, same transaction) -> relay -> RabbitMQ"
api POST "/trips/$BID_TRIP/bids/$WIN/accept" "$RIDER"
check "bid accepted" 200 "$CODE"
check "fare is the bid" 15000 "$(jget 'd["trip"]["fare_cents"]')"; said

step "14. The losing driver is told" "GET /notifications" "RabbitMQ queue monolith.trip-events -> monolith consumer -> notification"
check "bid.lost notification for preecha" 1 "$(eventually 10 "any(n.get('type')=='bid.lost' and n.get('trip_id')==$BID_TRIP for n in d)" GET '/notifications?size=100' "$PREECHA")"
sleep 5   # RabbitMQ refreshes its management statistics every 5 s
echo "   RabbitMQ: messages published to monolith.trip-events: $RMQ_BEFORE before -> $(rmq_published) after"; pause

step "15. Kiat drives the bidding trip" "POST /trips/$BID_TRIP/start, /complete" "client -> gateway -> Trips -> monolith /internal/settlements"
api POST "/trips/$BID_TRIP/start" "$KIAT"; check "started" 200 "$CODE"
api POST "/trips/$BID_TRIP/complete" "$KIAT"
check "completed" 200 "$CODE"
check "charged the bid, not a Pricing fare" 15000 "$(jget 'd["payment"]["amount_cents"]')"; said

echo; echo "RESULT  pass $PASS  fail $FAIL"
[ "$FAIL" -eq 0 ]
