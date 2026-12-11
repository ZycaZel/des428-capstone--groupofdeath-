#!/usr/bin/env bash
# Beat 2 (Area D): the settlement call Trips -> monolith survives three injected failures.
# Each case: a real trip through the gateway (request, accept, start), a fault switch on, complete.
# "Survived" = the trip ends completed AND the driver is credited exactly once.
# Run from the repo root with the stack up:   bash scripts/beat2-failure-recovery.sh
# Keep the evidence:   bash scripts/beat2-failure-recovery.sh | tee docs/evidence/beat2-$(date +%Y%m%d-%H%M).txt
set -u
cd "$(dirname "$0")/.."
# Windows (Git Bash): python3 there is a Windows program. It cannot open Git Bash paths such as
# /tmp/..., and it ends every line it prints with \r. So temp files live in a path both sides can
# open, Python's output has \r stripped, and Git Bash does not rewrite /paths passed to docker.
TMPD=/tmp; command -v cygpath >/dev/null 2>&1 && TMPD=$(cygpath -m /tmp)
python3() { command python3 "$@" | tr -d '\r'; }
export MSYS_NO_PATHCONV=1

envval() { grep "^$1=" .env | head -1 | cut -d= -f2- | tr -d '\r'; }
GW=http://localhost:8080
KC=http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/token
SEED_PW="RideHail-2026$(printf '\041')"
PASS=0; FAIL=0

ms() { python3 -c 'import time; print(int(time.time()*1000))'; }
jget() { python3 -c "import sys,json; d=json.load(open('$TMPD/beat2.body')); print($1)" 2>/dev/null; }
api() {   # METHOD PATH TOKEN [JSON]  -> sets CODE, body in $TMPD/beat2.body
  if [ -n "${4:-}" ]; then
    CODE=$(curl -s -o $TMPD/beat2.body -w "%{http_code}" -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' -d "$4" "$GW$2")
  else
    CODE=$(curl -s -o $TMPD/beat2.body -w "%{http_code}" -X "$1" -H "Authorization: Bearer $3" "$GW$2")
  fi
}
check() {   # label expected actual
  local mark=FAIL
  if [ "$2" = "$3" ]; then mark=PASS; PASS=$((PASS+1)); else FAIL=$((FAIL+1)); fi
  printf "%-4s %-58s expect %-10s got %s\n" "$mark" "$1" "$2" "$3"
}
check_ge() {   # label minimum actual
  local mark=FAIL
  if [ "$3" -ge "$2" ] 2>/dev/null; then mark=PASS; PASS=$((PASS+1)); else FAIL=$((FAIL+1)); fi
  printf "%-4s %-58s expect >=%-8s got %s\n" "$mark" "$1" "$2" "$3"
}

SVC=$(curl -s -X POST "$KC" -d grant_type=client_credentials -d client_id=trips-service \
  -d client_secret="$(envval TRIPS_CLIENT_SECRET)" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("access_token",""))')
fault() {   # METHOD [JSON] -> /internal/faults from INSIDE the network, with the trips-service token
  docker compose exec -T trips node -e 'const [m,t,b]=process.argv.slice(1);fetch("http://monolith:8080/internal/faults",{method:m,headers:{Authorization:"Bearer "+t,"Content-Type":"application/json"},body:b||undefined}).then(r=>r.text()).then(x=>process.stdout.write(x)).catch(e=>process.stdout.write(JSON.stringify({error:e.message})))' "$1" "$SVC" "${2:-}" > $TMPD/beat2.fault
}
fget() { python3 -c "import json; d=json.load(open('$TMPD/beat2.fault')); print($1)" 2>/dev/null; }
trap 'fault DELETE' EXIT

echo "Beat 2 - failure recovery   $(date '+%Y-%m-%d %H:%M:%S')   commit $(git rev-parse --short HEAD)"
fault DELETE
[ "$(fget 'd["enabled"]')" = "True" ] || { echo "fault switches are off (ENABLE_FAULT_SWITCHES) or the stack is down"; exit 2; }

EMAIL="beat2-$(date +%s)@example.com"
api POST /riders "" "{\"email\":\"$EMAIL\",\"password\":\"Beat2Pass123\",\"name\":\"Beat Two\"}"
api POST /riders/login "" "{\"email\":\"$EMAIL\",\"password\":\"Beat2Pass123\"}"; RIDER=$(jget 'd["token"]')
api POST /drivers/login "" "{\"email\":\"kiat@example.com\",\"password\":\"$SEED_PW\"}"; DRIVER=$(jget 'd["token"]')
[ -n "$RIDER" ] && [ -n "$DRIVER" ] || { echo "could not sign in rider/driver"; exit 2; }
TRIP='{"pickup_addr":"Terminal 21, Sukhumvit","dropoff_addr":"Silom Complex","pickup_lat":13.7367,"pickup_lng":100.5626,"dropoff_lat":13.7278,"dropoff_lng":100.5341,"vehicle_type":"premium"}'

start_trip() {
  api POST /trips "$RIDER" "$TRIP"; TID=$(jget 'd["id"]')
  [ "$CODE" = 201 ] || { echo "   could not request a trip ($CODE): $(head -c 200 $TMPD/beat2.body)"; exit 2; }
  api POST "/trips/$TID/accept" "$DRIVER"; [ "$CODE" = 200 ] || { echo "   accept $CODE: $(head -c 200 $TMPD/beat2.body)"; exit 2; }
  api POST "/trips/$TID/start" "$DRIVER";  [ "$CODE" = 200 ] || { echo "   start $CODE: $(head -c 200 $TMPD/beat2.body)"; exit 2; }
}
earnings() { api GET /drivers/me/earnings "$DRIVER"; jget 'd["balance_cents"]'; }

echo; echo "== 1. lost-reply: the settlement is saved, then the answer is lost"
start_trip; BEFORE=$(earnings); echo "   trip $TID enroute, driver balance $BEFORE"
fault POST '{"mode":"lost-reply","count":1}'
api POST "/trips/$TID/complete" "$DRIVER"
check "complete answers (Trips retried with the same key)" 200 "$CODE"
check "trip status" completed "$(jget 'd["trip"]["status"]')"
EARN=$(jget 'd["driver_earning_cents"]'); AFTER=$(earnings)
check "driver credited exactly once (balance delta)" "$EARN" "$((AFTER - BEFORE))"
fault GET
check "fault fired" 1 "$(fget 'd["triggered"]')"
check "real settlement writes for trip $TID" 1 "$(fget "d['writes'].get('$TID', 0)")"
fault DELETE

echo; echo "== 2. slow-reply: the settlement is saved, the answer comes after the 2 s timeout"
start_trip; BEFORE=$(earnings); echo "   trip $TID enroute, driver balance $BEFORE"
fault POST '{"mode":"slow-reply","count":1,"delay_ms":2600}'
T0=$(ms); api POST "/trips/$TID/complete" "$DRIVER"; T1=$(ms)
check "complete answers (Trips timed out, retried with the same key)" 200 "$CODE"
check_ge "took at least the 2 s timeout (ms)" 2000 "$((T1 - T0))"
EARN=$(jget 'd["driver_earning_cents"]'); AFTER=$(earnings)
check "driver credited exactly once (balance delta)" "$EARN" "$((AFTER - BEFORE))"
fault GET
check "real settlement writes for trip $TID" 1 "$(fget "d['writes'].get('$TID', 0)")"
fault DELETE

echo; echo "== 3. down: settlements answer 503 for 8 s, nothing is saved"
start_trip; BEFORE=$(earnings); echo "   trip $TID enroute, driver balance $BEFORE"
fault POST '{"mode":"down","seconds":8}'
T0=$(ms); api POST "/trips/$TID/complete" "$DRIVER"
check "complete fails while down (in-call retries gave up)" 503 "$CODE"
api GET "/trips/$TID" "$RIDER"
check "trip not completed yet" enroute "$(jget 'd["status"]')"
fault GET
check "nothing saved while down" 0 "$(fget "d['writes'].get('$TID', 0)")"
echo "   nobody retries by hand now; waiting for the saga sweep (up to 60 s)..."
STATUS=enroute
for i in $(seq 1 60); do
  sleep 1; api GET "/trips/$TID" "$RIDER"; STATUS=$(jget 'd["status"]')
  [ "$STATUS" = completed ] && break
done
T1=$(ms)
check "trip completed by the saga sweep" completed "$STATUS"
echo "   recovered $(( (T1 - T0) / 1000 )) s after the failed request"
api POST "/trips/$TID/complete" "$DRIVER"
check "repeating complete returns the same settlement" 200 "$CODE"
EARN=$(jget 'd["driver_earning_cents"]'); AFTER=$(earnings)
check "driver credited exactly once (balance delta)" "$EARN" "$((AFTER - BEFORE))"
fault GET
check "real settlement writes for trip $TID" 1 "$(fget "d['writes'].get('$TID', 0)")"

echo; echo "RESULT  pass $PASS  fail $FAIL"
[ "$FAIL" -eq 0 ]
