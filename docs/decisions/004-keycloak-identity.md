# 004 - Every service checks a Keycloak token itself (Area B: Secure)

Status: **done**: identity, service-to-service tokens, and one BOLA flaw found and fixed.
Owner: Area B.

| Stage | What | Commit |
|---|---|---|
| 1 | Trips verifies Keycloak RS256 tokens itself (JWKS signature, exp, iss, aud); legacy HS256 behind a temporary switch | 32cca67 |
| 2 | Pricing `/internal/*` needs a service token; monolith and Trips call it with client-credentials tokens | 33560f4, 226a8a8 |
| 3 | Monolith signs users in through Keycloak (5-min access token + refresh token); registration creates the Keycloak user | d7f8375, c95f910 |
| 4 | Monolith `/internal/*` needs a trips-service token | 70ea86c |
| 5 | Trips `/internal/*` needs a monolith token | 4580e39 |
| 6 | Tokens never written to the monolith's logs | 5586e32 |
| 7 | `scripts/beat3-auth-rejection.sh` + evidence; latency before vs after | e5de374, 009620b |
| 8 | Legacy HS256 path and the shared `JWT_SECRET` removed | 86cd755 |
| 9 | BOLA in the public ratings endpoints: a failing test first, then the fix | 59deb72 + the fix commit |

## Who is who (realm `bangkok-ride`, file `keycloak/bangkok-ride-realm.json`)

| Caller | Keycloak client | How it gets a token | `aud` | Identity in the token |
|---|---|---|---|---|
| rider / driver / admin | `monolith` | sign-in at the monolith (password grant), 5-min access token + refresh token | `trips-api`, `pricing-api` | `ride_id` (the monolith's own id) + `role` |
| the monolith as a service | `monolith` (service account) | client credentials, cached | `trips-api`, `pricing-api` | no `ride_id`; `azp=monolith` |
| the Trips service | `trips-service` | client credentials, cached | `pricing-api`, `monolith-api` | no `ride_id`; `azp=trips-service` |

The monolith's service account holds only `manage-users` / `view-users` (to create users at registration), not realm admin.
The realm file has no signing keys and no real client secrets (`${MONOLITH_CLIENT_SECRET}`, `${TRIPS_CLIENT_SECRET}` from `.env`).

## Who accepts what

Every service checks the token itself, with Keycloak's public keys (JWKS, cached), RS256 only.

| API | Checks | Accepts | Answer otherwise |
|---|---|---|---|
| Trips public (`/trips...`) | signature, exp, iss, `aud=trips-api`, `ride_id` + `role` | a user's token; then ownership: only a participant may see/act on a trip | 401; not a participant -> 403 |
| Monolith API + web pages | signature, exp, iss, `azp=monolith`, `ride_id` + `role` | a user's token (Bearer or `ride_token` cookie, refreshed from `ride_token_refresh`) | 401 |
| Pricing `/internal/*` | signature, exp, iss, `aud=pricing-api`, no `ride_id`, `azp` in {monolith, trips-service} | service tokens | bad token 401; user token / other caller 403 |
| Trips `/internal/*` | signature, exp, iss, `aud=trips-api`, no `ride_id`, `azp=monolith` | the monolith's service token | 401 / 403 |
| Monolith `/internal/*` | signature, exp, iss, `aud=monolith-api`, no `ride_id`, `azp=trips-service` | the Trips service token | 401 / 403 |
| Pricing `/pricing/quote`, `/vehicle-types` | none | anyone (public price list) | - |
| Gateway `/internal/...` | - | nobody | 404 |

## Facts from our own runs

- `bash scripts/beat3-auth-rejection.sh`: pass 27, fail 0 (`docs/evidence/beat3-20261107-2211.txt`).
  Refusal reasons seen: no token; `ERR_JWS_SIGNATURE_VERIFICATION_FAILED` (tampered);
  `ERR_JOSE_ALG_NOT_ALLOWED` (same claims re-signed with HS256); `ERR_JWT_EXPIRED` (a real Keycloak
  token after its exp); `ERR_JWT_CLAIM_VALIDATION_FAILED` (wrong audience); user token on an internal
  API -> 403; rider B reading rider A's trip -> 403 "you are not a participant on this trip";
  `/internal/...` through the gateway -> 404 even with a valid service token.
- Clean boot (`docker compose down -v && up -d --build`): pricing 15/0, trips 24/0, monolith 41/0,
  e2e 4/1. The one e2e failure is the browser journey: the `ride_token` cookie is `Secure` over plain
  http, which was there before Area B.
- Latency, same machine and method, 50 trips x 3 runs (`docs/evidence/area-b-latency-2026-11-07.md`):
  whole-trip p50 before 14.4 / 13.9 / 13.6 ms, after 14.3 / 13.5 / 13.2 ms. Run-to-run spread is
  larger than the before/after difference.
- Logs: before 5586e32 the monolith logged `"authorization":"Bearer eyJ..."`; after it, a register +
  API call + web sign-in left 0 `eyJ` strings and 2 `[REDACTED]` markers in the monolith's logs.
- A realm export after test runs held 76 users; 67 were made by tests. Only the 7 seed users and 2
  service accounts are committed; `keycloak-export.sh` now drops the rest.

## Decisions taken on the way (be ready to explain each)

1. **Each service verifies tokens itself (JWKS), it does not trust the gateway or the network.**
   nginx hiding `/internal/` stays, but it is no longer the only guard: settlements and refunds move money.
2. **Identity = `ride_id` + `role` claims**, mapped from Keycloak user attributes. Every table keeps
   using the monolith's ids, so ownership checks did not change.
3. **Sign-in still checks the password the monolith stores, then asks Keycloak for the tokens.**
   Registration creates the Keycloak user too; if Keycloak refuses, the new local row is deleted
   (compensating action).
4. **An email that already belongs to another role is refused (409), never overwritten.** Otherwise
   registering as a driver with a rider's email would reset that rider's Keycloak password: account takeover.
5. **Sessions (S1): 5-minute access token + refresh token.** Browsers get two httpOnly cookies and are
   refreshed transparently; API clients use `POST /auth/refresh`; sign-out ends the Keycloak session.
6. **Services call each other with client-credentials tokens, one client per service** (least privilege),
   with an allow-list of callers (`azp`) and a refusal of any token carrying `ride_id` on `/internal/*`.
7. **Strangler fig for tokens:** Trips accepted the old HS256 tokens behind a switch until the monolith
   signed users in through Keycloak; then the code and the shared secret were deleted.
8. **Signing keys are not committed**, so Keycloak makes new ones on every fresh boot. Services
   cache service tokens; on a 401 they drop the cached token and retry once.
9. **Credentials are redacted from logs** (Authorization, Cookie, Set-Cookie, password, refresh_token).
10. **The price list stays public** (`/pricing/quote`, `/vehicle-types`): it is not personal data.

## BOLA found and fixed

- **How we looked.** `scripts/bola-scan.sh` calls every route that takes an object id (payments,
  ratings, notifications, trip pages, trips, bids) as a user who does NOT own the object, with a marker
  hidden in the owner's trip. 21 of 21 refuse (403), leak nothing and leave the owner's object
  unchanged (`docs/evidence/bola-scan-*.txt`).
- **What we found.** `GET /drivers/:id/ratings` and `GET /riders/:id/ratings` (inherited code, meant as
  a public reputation) needed no login and returned every review with its `trip_id`, `rider_id`,
  `driver_id` and exact time. Walking the ids rebuilds who rode with whom, and when: object data
  reached by changing an id in the URL (OWASP API1, at the property level API3).
- **The fix.** The reputation stays public (stars, comment, who reviewed, the day). The trips, the
  people and the exact time are shown only to the owner: the caller's `ride_id` and `role` must match
  the `:id` in the path.
- **Proof.** A Trips e2e test committed while it fails (59deb72, `docs/evidence/area-b-bola-before.txt`:
  "anonymous must not see trip_id"), passing after the fix (`area-b-bola-after.txt`, trips 25/0).
  `beat3-auth-rejection.sh` group 7 shows it live: pass 29, fail 0.
- **Why not simply close the endpoint:** riders and drivers use the reputation to decide; the feature
  is fine, the identifiers behind it were the flaw.

## The browser-journey test (fixed)

The whole-system test "the browser journey still works" had failed since before Area B: in production
mode the session cookies are `Secure`, which clients send back only over HTTPS, and this stack serves
plain http. One setting now decides it for every cookie: `COOKIE_SECURE` (default: Secure in
production; docker-compose sets `false` because it serves http; set `true` behind TLS). Session
cookies stay `HttpOnly` and `SameSite=Lax`. e2e before 4/1, after 5/0
(`docs/evidence/area-b-cookie-before.txt`, `area-b-cookie-after.txt`).

## Open

- Keycloak runs in dev mode (H2). If Keycloak is down, sign-in and registration fail with 503; tokens
  already issued keep working until they expire because the keys are cached. Measured on 12 Nov 2026 (`docs/evidence/area-b-keycloak-down-20261112-1304.txt`): with Keycloak stopped, a token issued before still got 200 from Trips and the monolith, a new sign-in got 503, the public price list stayed 200, and sign-in worked again once Keycloak started. A recreated Keycloak has new signing keys, so earlier tokens stop working and users sign in again.
- The password lives in two places (monolith SQLite and Keycloak). Moving sign-in fully to Keycloak
  would remove the copy in the monolith.
- Reported to Area A: the monolith's SQLite is reseeded on restart, so ids can be reused while Trips
  keeps old rows.

## How this was built

Code was written with help from an AI assistant (Claude). Every test result, number and evidence file
above comes from our own runs on our machine.
