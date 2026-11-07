#!/usr/bin/env bash
# Export the bangkok-ride realm (clients, mappers, seeded users) to keycloak/bangkok-ride-realm.json,
# in a form that is safe to commit:
#   - realm signing keys are removed (Keycloak generates fresh ones on import; services use JWKS)
#   - client secrets become ${ENV_VAR} placeholders, filled from .env at import time
# Keycloak's dev database (H2) is locked while the server runs, so we export from a copy.
set -euo pipefail
cd "$(dirname "$0")/.."
TMP=$(mktemp -d)
mkdir -p "$TMP/out" && chmod 777 "$TMP/out"
docker compose stop keycloak
docker compose cp keycloak:/opt/keycloak/data/h2 "$TMP/h2"
docker compose start keycloak
docker run --rm -v "$TMP/h2":/opt/keycloak/data/h2 -v "$TMP/out":/tmp/export \
  quay.io/keycloak/keycloak:26.0 export --dir /tmp/export --realm bangkok-ride --users realm_file
python3 - "$TMP/out/bangkok-ride-realm.json" keycloak/bangkok-ride-realm.json <<'PY'
import json, sys
src, dst = sys.argv[1], sys.argv[2]
realm = json.load(open(src))
realm.get("components", {}).pop("org.keycloak.keys.KeyProvider", None)
# Users created by test runs (registration now creates Keycloak users) must not be committed:
# keep only the users already in the committed realm file. KEEP_ALL_USERS=1 keeps everyone
# (use it when you add a seed user on purpose).
import os
if os.path.exists(sys.argv[2]) and os.environ.get("KEEP_ALL_USERS", "") in ("", "0"):
    keep = {u["username"] for u in json.load(open(sys.argv[2])).get("users", [])}
    before = len(realm.get("users", []))
    realm["users"] = [u for u in realm.get("users", []) if u["username"] in keep]
    print(f"users: kept {len(realm['users'])}, dropped {before - len(realm['users'])} created by test runs")
placeholders = {"monolith": "${MONOLITH_CLIENT_SECRET}", "trips-service": "${TRIPS_CLIENT_SECRET}"}
for c in realm.get("clients", []):
    if c.get("clientId") in placeholders:
        c["secret"] = placeholders[c["clientId"]]
    elif c.get("secret") and not c.get("publicClient"):
        print("WARNING: a real secret is still on client", c["clientId"])
json.dump(realm, open(dst, "w"), indent=2)
print("wrote", dst)
PY
rm -rf "$TMP"
