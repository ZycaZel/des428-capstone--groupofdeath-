#!/usr/bin/env bash
# Area B: object-level authorization scan (BOLA). Every route that takes an object id is called by a
# user who does NOT own that object. A route passes when it refuses (401/403/404/409), does not leak
# the owner's data (a marker hidden in the owner's trip), and leaves the owner's object unchanged.
# Run from the repo root with the stack up:   bash scripts/bola-scan.sh
set -u
cd "$(dirname "$0")/.."
# Windows (Git Bash): python3 there is a Windows program. It cannot open Git Bash paths such as
# /tmp/..., and it ends every line it prints with \r. So temp files live in a path both sides can
# open, Python's output has \r stripped, and Git Bash does not rewrite /paths passed to docker.
TMPD=/tmp; command -v cygpath >/dev/null 2>&1 && TMPD=$(cygpath -m /tmp)
python3() { command python3 "$@" | tr -d '\r'; }
export MSYS_NO_PATHCONV=1
GW=http://localhost:8080
SEED_PW="RideHail-2026$(printf '\041')"
STAMP=$(date +%s)
MARK="BOLA-MARK-$STAMP"
PASS=0; FAIL=0
B=$TMPD/bola.body

j() { python3 -c "import sys,json; d=json.load(open('$B')); print($1)" 2>/dev/null; }
api() {   # METHOD PATH TOKEN [JSON]
  if [ -n "${4:-}" ]; then
    CODE=$(curl -s -o $B -w "%{http_code}" -X "$1" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' -d "$4" "$GW$2")
  else
    CODE=$(curl -s -o $B -w "%{http_code}" -X "$1" -H "Authorization: Bearer $3" "$GW$2")
  fi
}
page() {  # METHOD PATH TOKEN   (a browser page; the token rides in the ride_token cookie)
  CODE=$(curl -s -o $B -w "%{http_code}" -X "$1" -H "Cookie: ride_token=$3" "$GW$2")
}
deny() {  # an API call by the wrong user must be refused and leak nothing
  local mark=FAIL leak=""
  grep -q "$MARK" $B && leak=" LEAKED"
  if echo "$CODE" | grep -qE '^(401|403|404|409)$' && [ -z "$leak" ]; then mark=PASS; PASS=$((PASS+1)); else FAIL=$((FAIL+1)); fi
  printf "%-4s %-60s got %s%s  %s\n" "$mark" "$1" "$CODE" "$leak" "$(head -c 70 $B | tr -d '\n')"
}
noleak() { # a page for the wrong user may render, but must not show the owner's data
  local mark=PASS
  if grep -q "$MARK" $B; then mark=FAIL; FAIL=$((FAIL+1)); else PASS=$((PASS+1)); fi
  printf "%-4s %-60s got %s%s\n" "$mark" "$1" "$CODE" "$([ $mark = FAIL ] && echo ' LEAKED')"
}
same() {  # label expected actual
  local mark=FAIL
  if [ "$2" = "$3" ]; then mark=PASS; PASS=$((PASS+1)); else FAIL=$((FAIL+1)); fi
  printf "%-4s %-60s expect %-12s got %s\n" "$mark" "$1" "$2" "$3"
}
need() { [ -n "$2" ] || { echo "setup failed: $1 ($CODE $(head -c 200 $B))"; exit 2; }; }

newrider() {
  local e="bola-$1-$STAMP@example.com"
  api POST /riders "" "{\"email\":\"$e\",\"password\":\"BolaPass123\",\"name\":\"Bola $1\"}"
  api POST /riders/login "" "{\"email\":\"$e\",\"password\":\"BolaPass123\"}"; j 'd["token"]'
}
seeddriver() { api POST /drivers/login "" "{\"email\":\"$1\",\"password\":\"$SEED_PW\"}"; j 'd["token"]'; }
notes() { api GET "/notifications?size=100" "$1"; }
first_note() { notes "$1"; j '(d if isinstance(d, list) else d.get("items", []))[0]["id"]'; }
note_state() { notes "$1"; j "[{k: v for k, v in n.items() if 'read' in k} for n in (d if isinstance(d, list) else d.get('items', [])) if n.get('id') == $2]"; }

echo "BOLA scan   $(date '+%Y-%m-%d %H:%M:%S')   commit $(git rev-parse --short HEAD)   marker $MARK"
RA=$(newrider A); need "rider A" "$RA"
RB=$(newrider B); need "rider B" "$RB"
DA=$(seeddriver kiat@example.com); need "driver A (kiat)" "$DA"
DB=$(seeddriver preecha@example.com); need "driver B (preecha)" "$DB"
TRIP="{\"pickup_addr\":\"$MARK\",\"dropoff_addr\":\"Silom Complex\",\"pickup_lat\":13.7367,\"pickup_lng\":100.5626,\"dropoff_lat\":13.7278,\"dropoff_lng\":100.5341,\"vehicle_type\":\"premium\""

echo "== setup: rider A's trip 1 (completed, paid), trip 2 (matched), trip 3 (bidding, kiat bid)"
api POST /trips "$RA" "$TRIP}"; T1=$(j 'd["id"]'); need "trip 1" "$T1"
api POST "/trips/$T1/accept" "$DA"; api POST "/trips/$T1/start" "$DA"; api POST "/trips/$T1/complete" "$DA"
P=$(j 'd["payment"]["id"]'); need "payment of trip 1" "$P"
api POST /trips "$RA" "$TRIP}"; T2=$(j 'd["id"]'); need "trip 2" "$T2"
api POST "/trips/$T2/accept" "$DA"; same "setup: trip 2 accepted by driver A" 200 "$CODE"
api POST /trips "$RA" "$TRIP,\"ride_type\":\"bidding\",\"max_fare_cents\":20000}"; T3=$(j 'd["id"]'); need "trip 3 (bidding)" "$T3"
api POST "/trips/$T3/bids" "$DA" '{"amount_cents":15000}'; BID=$(j 'd["id"]'); need "kiat's bid on trip 3" "$BID"
sleep 3
NA=$(first_note "$RA"); ND=$(first_note "$DA")
echo "   trips $T1 $T2 $T3, payment $P, bid $BID, rider A note ${NA:-none}, driver A note ${ND:-none}"

echo; echo "== monolith API"
api GET "/payments/$P" "$RB";                              deny "rider B reads rider A's payment"
api GET "/payments/$P" "$DB";                              deny "driver B reads a payment of driver A's trip"
api POST "/trips/$T1/rating" "$RB" '{"stars":1}';          deny "rider B rates rider A's trip"
api POST "/trips/$T1/driver-rating" "$DB" '{"stars":1}';   deny "driver B rates the rider of driver A's trip"
api POST "/trips/$T1/rating" "$RA" '{"stars":5}';          same "rider A can still rate (nothing was used up)" 200 "$CODE"
if [ -n "$NA" ]; then
  BEFORE=$(note_state "$RA" "$NA")
  api POST "/notifications/$NA/read" "$RB";                deny "rider B marks rider A's notification read"
  same "rider A's notification unchanged" "$BEFORE" "$(note_state "$RA" "$NA")"
fi
if [ -n "$ND" ]; then
  BEFORE=$(note_state "$DA" "$ND")
  api POST "/notifications/$ND/read" "$DB";                deny "driver B marks driver A's notification read"
  same "driver A's notification unchanged" "$BEFORE" "$(note_state "$DA" "$ND")"
fi

echo; echo "== web pages (token in the cookie)"
page GET "/my/trips/$T1" "$RB";                            noleak "rider B opens rider A's trip page"
page GET "/driver/trips/$T1" "$DB";                        noleak "driver B opens driver A's trip page"
if [ -n "$NA" ]; then
  BEFORE=$(note_state "$RA" "$NA")
  page POST "/web/notifications/$NA/read" "$RB"
  same "web: rider B cannot mark rider A's notification" "$BEFORE" "$(note_state "$RA" "$NA")"
fi

echo; echo "== Trips API"
api GET "/trips/$T1" "$RB";                                deny "rider B reads rider A's trip"
api GET "/trips/$T1" "$DB";                                deny "driver B reads driver A's trip"
api POST "/trips/$T2/cancel" "$RB" '{}';                   deny "rider B cancels rider A's trip"
api POST "/trips/$T2/start" "$DB";                         deny "driver B starts driver A's trip"
api POST "/trips/$T2/complete" "$DB";                      deny "driver B completes driver A's trip"
api POST "/trips/$T2/driver-cancel" "$DB" '{}';            deny "driver B cancels driver A's trip"
api GET "/trips/$T2" "$RA";                                same "trip 2 still matched" matched "$(j 'd["status"]')"
api GET "/trips/$T3/bids" "$RB";                           deny "rider B lists the bids on rider A's trip"
api POST "/trips/$T3/bids/$BID/accept" "$RB";              deny "rider B accepts a bid on rider A's trip"
api POST "/trips/$T3/bids/$BID/withdraw" "$DB";            deny "driver B withdraws driver A's bid"
api GET "/trips/$T3/bids" "$RA";                           same "kiat's bid still pending" pending "$(j '[b["status"] for b in d if b["id"] == '"$BID"'][0]')"

api POST "/trips/$T2/cancel" "$RA" '{}' ; api POST "/trips/$T3/cancel" "$RA" '{}'
echo; echo "RESULT  pass $PASS  fail $FAIL"
[ "$FAIL" -eq 0 ]
