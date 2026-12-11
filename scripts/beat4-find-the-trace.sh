#!/usr/bin/env bash
# Beat 4 (Area E): fire ONE real request, then find that SAME request as ONE trace in Jaeger,
# spanning both seams (monolith -> Trips -> Pricing). Proves: traces across both seams, and that
# a structured log line and its Jaeger trace can be matched by trace_id.
# Run from the repo root with the stack up:   bash scripts/beat4-find-the-trace.sh
# Keep the evidence:   bash scripts/beat4-find-the-trace.sh | tee docs/evidence/beat4-$(date +%Y%m%d-%H%M).txt
set -u
cd "$(dirname "$0")/.."
# Windows (Git Bash): python3 there is a Windows program. It cannot open Git Bash paths such as
# /tmp/..., and it ends every line it prints with \r. So temp files live in a path both sides can
# open, Python's output has \r stripped, and Git Bash does not rewrite /paths passed to docker.
TMPD=/tmp; command -v cygpath >/dev/null 2>&1 && TMPD=$(cygpath -m /tmp)
python3() { command python3 "$@" | tr -d '\r'; }
export MSYS_NO_PATHCONV=1

GW=http://localhost:8080
JAEGER=http://localhost:16686
PW="RideHail-2026$(printf '\041')"   # seed users' password (see README)
MAX_TIME=5                            # --max-time on every curl: never hang the script
POLL_ATTEMPTS=20
POLL_INTERVAL=3                       # 20 x 3s = 60s max wait for the trace to be COMPLETE
EXPECTED_SERVICES="monolith trips pricing"
PASS=0; FAIL=0

json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }

check() {   # label expected got
  local code=${3%% *} mark=FAIL
  if echo "$code" | grep -qE "^($2)$"; then PASS=$((PASS+1)); mark=PASS; else FAIL=$((FAIL+1)); fi
  printf "%-4s %-55s expect %-7s got %s\n" "$mark" "$1" "$2" "$3"
}

echo "Beat 4 - find the trace   $(date '+%Y-%m-%d %H:%M:%S')   commit $(git rev-parse --short HEAD)"

# ---- preflight: fail fast and clearly, never sit polling a stack that isn't up -----------------
echo "== preflight"
GW_CODE=$(curl -s --max-time "$MAX_TIME" -o /dev/null -w "%{http_code}" "$GW/gateway/health")
if [ "$GW_CODE" != "200" ]; then
  echo "ERROR: gateway did not answer /gateway/health (got '$GW_CODE'). Is the stack up? (docker compose ps)"
  exit 2
fi
echo "  gateway reachable (200)"

JAEGER_CODE=$(curl -s --max-time "$MAX_TIME" -o /dev/null -w "%{http_code}" "$JAEGER/api/services")
if [ "$JAEGER_CODE" != "200" ]; then
  echo "ERROR: Jaeger did not answer /api/services (got '$JAEGER_CODE'). Is it up? (docker compose ps jaeger)"
  exit 2
fi
echo "  Jaeger reachable (200)"

# ---- fire one real request that crosses BOTH seams: monolith -> Trips -> Pricing ---------------
echo; echo "== firing one request: POST /web/trips (Bearer auth, no cookie)"
TOKEN=$(curl -s --max-time "$MAX_TIME" -X POST "$GW/riders/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"nong@example.com\",\"password\":\"$PW\"}" | json 'd.get("token","")')
if [ -z "$TOKEN" ]; then
  echo "ERROR: could not log in - is the stack up and seeded?"
  exit 2
fi

HEADERS=$(mktemp "$TMPD/beat4-headers.XXXXXX")   # in $TMPD: Windows curl must be able to write it
curl -s --max-time "$MAX_TIME" -D "$HEADERS" -o /dev/null -X POST "$GW/web/trips" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode "pickup_addr=Sanam Luang" \
  --data-urlencode "pickup_lat=13.7563" \
  --data-urlencode "pickup_lng=100.5018" \
  --data-urlencode "dropoff_addr=Siam" \
  --data-urlencode "dropoff_lat=13.7466" \
  --data-urlencode "dropoff_lng=100.5393" \
  --data-urlencode "vehicle_type=economy"
unset TOKEN

STATUS=$(head -1 "$HEADERS" | grep -oE '[0-9]{3}')
REQ_ID=$(grep -i '^x-request-id:' "$HEADERS" | tr -d '\r' | cut -d' ' -f2)
check "trip request accepted" 303 "$STATUS"

if [ -z "$REQ_ID" ]; then
  echo "ERROR: no X-Request-Id on the response - cannot correlate a trace. Aborting."
  rm -f "$HEADERS"
  echo; echo "RESULT  pass $PASS  fail $((FAIL+1))"
  exit 1
fi
rm -f "$HEADERS"
echo "  X-Request-Id: $REQ_ID"

# ---- find the trace_id: via the monolith's own log line, not guessed ---------------------------
echo; echo "== correlating the log line (requestId -> trace_id)"
TRACE_ID=""
for attempt in $(seq 1 5); do
  LINE=$(docker compose logs monolith --tail 200 2>/dev/null | grep "$REQ_ID" | tail -1)
  if [ -n "$LINE" ]; then
    TRACE_ID=$(echo "$LINE" | sed -n 's/.*"trace_id":"\([a-f0-9]*\)".*/\1/p')
    [ -n "$TRACE_ID" ] && break
  fi
  sleep 1
done
check "log line found with a trace_id" "PASS" "$([ -n "$TRACE_ID" ] && echo PASS || echo FAIL)"

if [ -z "$TRACE_ID" ]; then
  echo "ERROR: could not find trace_id for request $REQ_ID in the monolith's logs."
  echo; echo "RESULT  pass $PASS  fail $((FAIL+1))"
  exit 1
fi
echo "  trace_id: $TRACE_ID"
echo "  Jaeger UI: $JAEGER/trace/$TRACE_ID"

# ---- poll Jaeger for the trace - retries, not a single immediate check -------------------------
# IMPORTANT: "a trace exists" is not the same as "the trace is complete". Each service has its
# OWN independent batch-export timer (not synchronized with the others' - see telemetry.js's
# comments), so the root service's (monolith's) spans can land in Jaeger before Trips' and
# Pricing's do. An earlier run of this exact script proved this empirically: it stopped as soon
# as ANY data existed and reported a 1-service, 30-span trace - the SAME trace_id, re-queried a
# little later, had the full 59 spans across all 3 services. So the loop below keeps polling
# until all of {$EXPECTED_SERVICES} are present, not just until the trace id resolves to anything.
echo; echo "== polling Jaeger until the trace is COMPLETE: {$EXPECTED_SERVICES} all present (up to $POLL_ATTEMPTS attempts, ${POLL_INTERVAL}s apart)"
TRACE_JSON=""
COMPLETE="false"
for attempt in $(seq 1 "$POLL_ATTEMPTS"); do
  RESP=$(curl -s --max-time "$MAX_TIME" "$JAEGER/api/traces/$TRACE_ID")
  COUNT=$(echo "$RESP" | json 'len(d.get("data") or [])')
  if [ "$COUNT" = "1" ]; then
    TRACE_JSON="$RESP"
    FOUND=$(echo "$RESP" | json 'sorted(set(p["serviceName"] for p in d["data"][0]["processes"].values()))')
    MISSING=""
    for svc in $EXPECTED_SERVICES; do
      echo "$FOUND" | grep -q "'$svc'" || MISSING="$MISSING $svc"
    done
    if [ -z "$MISSING" ]; then
      COMPLETE="true"
      echo "  complete on attempt $attempt/$POLL_ATTEMPTS: $FOUND"
      break
    fi
    echo "  attempt $attempt/$POLL_ATTEMPTS: trace exists but incomplete (have $FOUND, still waiting on:$MISSING)"
  else
    echo "  attempt $attempt/$POLL_ATTEMPTS: not indexed in Jaeger yet"
  fi
  sleep "$POLL_INTERVAL"
done
check "trace is COMPLETE (all 3 services) within ${POLL_ATTEMPTS}x${POLL_INTERVAL}s" "true" "$COMPLETE"

if [ -z "$TRACE_JSON" ]; then
  echo "ERROR: trace $TRACE_ID never appeared in Jaeger at all within the poll budget."
  echo; echo "RESULT  pass $PASS  fail $((FAIL+1))"
  exit 1
fi

# ---- verify against the REAL services Jaeger reports, not a hardcoded guess --------------------
echo; echo "== verifying against Jaeger's own service registry (/api/services), not a hardcoded guess"
KNOWN_SERVICES=$(curl -s --max-time "$MAX_TIME" "$JAEGER/api/services" | json 'sorted(d.get("data") or [])')
echo "  Jaeger currently reports: $KNOWN_SERVICES"

TRACE_SERVICES=$(echo "$TRACE_JSON" | json 'sorted(set(p["serviceName"] for p in d["data"][0]["processes"].values()))')
echo "  this trace spans:        $TRACE_SERVICES"

for svc in monolith trips pricing; do
  in_registry=$(echo "$KNOWN_SERVICES" | grep -c "'$svc'")
  check "Jaeger's registry knows about '$svc'" "^[1-9]" "$in_registry"
  in_trace=$(echo "$TRACE_SERVICES" | grep -c "'$svc'")
  check "this trace includes '$svc'" "^[1-9]" "$in_trace"
done

ROOT_OP=$(echo "$TRACE_JSON" | json 'next((s["operationName"] for s in d["data"][0]["spans"] if not s["references"]), "")')
# Not using check() here: its ${3%% *} keeps only the first word of "got", which is right for
# beat2/beat3's "status code + body snippet" checks but would wrongly truncate "POST /web/trips"
# to just "POST" and could never match. Exact string compare instead.
if [ "$ROOT_OP" = "POST /web/trips" ]; then PASS=$((PASS+1)); mark=PASS; else FAIL=$((FAIL+1)); mark=FAIL; fi
printf "%-4s %-55s expect %-7s got %s\n" "$mark" "root span operation" "POST /web/trips" "$ROOT_OP"

SPAN_COUNT=$(echo "$TRACE_JSON" | json 'len(d["data"][0]["spans"])')
check "trace has multiple spans (not a lone root)" "[2-9][0-9]*" "$SPAN_COUNT"

echo; echo "RESULT  pass $PASS  fail $FAIL"
[ "$FAIL" -eq 0 ]
