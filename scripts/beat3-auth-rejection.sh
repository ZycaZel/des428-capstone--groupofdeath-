#!/usr/bin/env bash
# Beat 3 (Area B): every service checks the Keycloak token ITSELF.
# Fires real requests with good and bad tokens at Trips, Pricing and the monolith and prints a table.
# Run from the repo root with the stack up:   bash scripts/beat3-auth-rejection.sh
# Keep the evidence:   bash scripts/beat3-auth-rejection.sh | tee docs/evidence/beat3-$(date +%Y%m%d-%H%M).txt
set -u
cd "$(dirname "$0")/.."
# Windows (Git Bash): python3 there is a Windows program. It cannot open Git Bash paths such as
# /tmp/..., and it ends every line it prints with \r. So temp files live in a path both sides can
# open, Python's output has \r stripped, and Git Bash does not rewrite /paths passed to docker.
TMPD=/tmp; command -v cygpath >/dev/null 2>&1 && TMPD=$(cygpath -m /tmp)
python3() { command python3 "$@" | tr -d '\r'; }
export MSYS_NO_PATHCONV=1

envval() { grep "^$1=" .env | head -1 | cut -d= -f2- | tr -d '\r'; }
MONO_SECRET=$(envval MONOLITH_CLIENT_SECRET)
TRIPS_SECRET=$(envval TRIPS_CLIENT_SECRET)
KC_PASS=$(envval KEYCLOAK_ADMIN_PASSWORD)
PW="RideHail-2026$(printf '\041')"          # seed users' password
GW=http://localhost:8080
KC=http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/token
PASS=0; FAIL=0

json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
client_token() { curl -s -X POST "$KC" -d grant_type=client_credentials -d client_id="$1" -d client_secret="$2" | json 'd.get("access_token","")'; }
admincli_token() { curl -s -X POST "$KC" -d grant_type=password -d client_id=admin-cli -d username="$1" -d password="$PW" | json 'd.get("access_token","")'; }
rider_login() { curl -s -X POST "$GW/riders/login" -H 'Content-Type: application/json' -d "{\"email\":\"$1\",\"password\":\"$PW\"}" | json 'd.get("token","")'; }
tamper() { local t=$1; if [ "${t: -6}" = "AAAAAA" ]; then echo "${t%??????}BBBBBB"; else echo "${t%??????}AAAAAA"; fi; }
exp_of() { python3 -c 'import sys,json,base64; t=sys.argv[1].split(".")[1]; t+="="*(-len(t)%4); print(json.loads(base64.urlsafe_b64decode(t))["exp"])' "$1"; }
forge_hs256() {   # same claims, re-signed with HS256 and a guessed secret (algorithm-confusion attempt)
  python3 - "$1" <<'PY'
import sys, json, base64, hmac, hashlib
t = sys.argv[1].split(".")
claims = json.loads(base64.urlsafe_b64decode(t[1] + "=" * (-len(t[1]) % 4)))
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
h = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
p = b64(json.dumps(claims).encode())
print(h + "." + p + "." + b64(hmac.new(b"secret", (h + "." + p).encode(), hashlib.sha256).digest()))
PY
}

via_gateway() {   # path token  -> "status body"   (from outside, like a real client)
  if [ -n "$2" ]; then curl -s -o $TMPD/beat3.body -w "%{http_code}" -H "Authorization: Bearer $2" "$GW$1"
  else curl -s -o $TMPD/beat3.body -w "%{http_code}" "$GW$1"; fi
  echo " $(head -c 90 $TMPD/beat3.body | tr -d '\n')"
}
inside() {        # url token  -> "status body"   (from INSIDE the Docker network: an attacker who got in)
  docker compose exec -T trips node -e 'const [u,t]=process.argv.slice(1);fetch(u,{headers:t?{Authorization:"Bearer "+t}:{}}).then(async r=>console.log(r.status+" "+(await r.text()).slice(0,90).replace(/\n/g," "))).catch(e=>console.log("000 "+e.message))' "$1" "${2:-}"
}
check() {         # label expected "status body"
  local code=${3%% *} mark=FAIL
  if echo "$code" | grep -qE "^($2)$"; then PASS=$((PASS+1)); mark=PASS; else FAIL=$((FAIL+1)); fi
  printf "%-4s %-52s expect %-7s got %s\n" "$mark" "$1" "$2" "$3"
}

echo "Beat 3 - auth rejection   $(date '+%Y-%m-%d %H:%M:%S')   commit $(git rev-parse --short HEAD)"
echo "== getting real tokens from Keycloak"
RIDER_A=$(rider_login nong@example.com)
RIDER_B=$(rider_login somchai@example.com)
MONO_SVC=$(client_token monolith "$MONO_SECRET")
TRIPS_SVC=$(client_token trips-service "$TRIPS_SECRET")
WRONG_AUD=$(admincli_token nong@example.com)
for v in RIDER_A RIDER_B MONO_SVC TRIPS_SVC WRONG_AUD; do
  eval "val=\$$v"; [ -n "$val" ] || { echo "could not get token $v - is the stack up?"; exit 2; }
done

echo "== minting short-lived tokens (monolith client lifespan 20 s for ~1 s, then restored)"
kc() { docker compose exec -T keycloak /opt/keycloak/bin/kcadm.sh "$@"; }
kc config credentials --server http://localhost:8081 --realm master --user admin --password "$KC_PASS" >/dev/null 2>&1
CID=$(kc get clients -r bangkok-ride -q clientId=monolith --fields id --format csv --noquotes | tr -d '\r')
ORIG=$(kc get "clients/$CID" -r bangkok-ride --fields attributes | python3 -c 'import sys,json; print(json.load(sys.stdin).get("attributes",{}).get("access.token.lifespan",""))')
restore() { kc update "clients/$CID" -r bangkok-ride -s "attributes.\"access.token.lifespan\"=$ORIG" >/dev/null 2>&1; }
trap restore EXIT
kc update "clients/$CID" -r bangkok-ride -s 'attributes."access.token.lifespan"=20'
EXP_RIDER=$(rider_login nong@example.com)
EXP_SVC=$(client_token monolith "$MONO_SECRET")
restore
WAIT=$(( $(exp_of "$EXP_RIDER") - $(date +%s) + 3 ))
if [ "$WAIT" -gt 0 ]; then echo "   waiting ${WAIT}s until they expire"; sleep "$WAIT"; fi

echo; echo "== 1. Trips user API, GET /trips (through the gateway)"
check "no token"                                  401 "$(via_gateway /trips "")"
check "signature tampered"                        401 "$(via_gateway /trips "$(tamper "$RIDER_A")")"
check "forged HS256 token with the same claims"   401 "$(via_gateway /trips "$(forge_hs256 "$RIDER_A")")"
check "expired (real Keycloak token, exp passed)" 401 "$(via_gateway /trips "$EXP_RIDER")"
check "wrong audience (admin-cli token)"          401 "$(via_gateway /trips "$WRONG_AUD")"
check "valid rider token"                         200 "$(via_gateway /trips "$RIDER_A")"

echo; echo "== 2. Pricing /internal/catalog (from inside the network)"
P=http://pricing:3003/internal/catalog
check "no token"                                  401 "$(inside $P "")"
check "signature tampered"                        401 "$(inside $P "$(tamper "$MONO_SVC")")"
check "expired service token"                     401 "$(inside $P "$EXP_SVC")"
check "wrong audience (admin-cli token)"          401 "$(inside $P "$WRONG_AUD")"
check "a rider's own token"                       403 "$(inside $P "$RIDER_A")"
check "monolith service token"                    200 "$(inside $P "$MONO_SVC")"
check "trips-service token"                       200 "$(inside $P "$TRIPS_SVC")"

echo; echo "== 3. Trips /internal/cancellation-reasons (from inside the network)"
T=http://trips:3001/internal/cancellation-reasons
check "no token"                                  401 "$(inside $T "")"
check "signature tampered"                        401 "$(inside $T "$(tamper "$MONO_SVC")")"
check "expired service token"                     401 "$(inside $T "$EXP_SVC")"
check "trips-service token (not for this API)"    401 "$(inside $T "$TRIPS_SVC")"
check "a rider's own token"                       403 "$(inside $T "$RIDER_A")"
check "monolith service token"                    200 "$(inside $T "$MONO_SVC")"

echo; echo "== 4. Monolith /internal/drivers/1 (from inside the network)"
M=http://monolith:8080/internal/drivers/1
check "no token"                                  401 "$(inside $M "")"
check "signature tampered"                        401 "$(inside $M "$(tamper "$TRIPS_SVC")")"
check "a rider's own token"                       401 "$(inside $M "$RIDER_A")"
check "monolith's own token (not for this API)"   401 "$(inside $M "$MONO_SVC")"
check "trips-service token"                       "200|404" "$(inside $M "$TRIPS_SVC")"

echo; echo "== 5. Gateway hides /internal even with a valid service token"
check "GET /internal/drivers/1 from outside"      404 "$(via_gateway /internal/drivers/1 "$TRIPS_SVC")"

echo; echo "== 6. Ownership: rider B asks for rider A's trip"
VT=$(curl -s "$GW/vehicle-types" | json '(d.get("vehicle_types", d) if isinstance(d, dict) else d)[0]["slug"]')
TRIP=$(curl -s -X POST "$GW/trips" -H "Authorization: Bearer $RIDER_A" -H 'Content-Type: application/json' \
  -d "{\"pickup_lat\":13.7563,\"pickup_lng\":100.5018,\"dropoff_lat\":13.7466,\"dropoff_lng\":100.5393,\"vehicle_type\":\"$VT\",\"pickup_addr\":\"Sanam Luang\",\"dropoff_addr\":\"Siam\"}")
TID=$(echo "$TRIP" | json 'd.get("id","")')
if [ -z "$TID" ]; then   # rider A may already have an open trip from an earlier run: use their latest one
  TID=$(curl -s "$GW/trips" -H "Authorization: Bearer $RIDER_A" | json 'd[0]["id"] if d else ""')
fi
if [ -n "$TID" ]; then
  check "rider A reads own trip $TID"               200 "$(via_gateway "/trips/$TID" "$RIDER_A")"
  check "rider B reads rider A's trip $TID"         "403|404" "$(via_gateway "/trips/$TID" "$RIDER_B")"
else
  echo "SKIP could not create a trip for rider A: $(echo "$TRIP" | head -c 400)"
fi

echo; echo "== 7. Public ratings: the reputation yes, the trips and people no (BOLA fix)"
CODE7=$(curl -s -o $TMPD/beat3.body -w "%{http_code}" "$GW/drivers/1/ratings")
check "anonymous reads driver 1's ratings"                 200 "$CODE7"
check "  ... and sees no trip_id, rider_id or exact time"  0 "$(python3 -c 'import sys,json; d=json.load(open(sys.argv[1])); print(sum(1 for x in d if "trip_id" in x or "rider_id" in x or "created_at" in x))' "$TMPD/beat3.body")"

echo; echo "RESULT  pass $PASS  fail $FAIL"
[ "$FAIL" -eq 0 ]
