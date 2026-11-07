// Black-box tests for the Pricing service, run against a RUNNING service:
//   docker compose run --rm pricing-test            (inside Docker, PRICING_URL=http://pricing:3003)
//   PRICING_URL=http://localhost:3003 npm test      (from your laptop, if the port is published)
//
// The first five tests are the monolith's own test/pricing.test.js and the catalog/quote parts of
// test/vehicle-pricing.test.js, moved here unchanged except for WHERE they send the request.
// Passing them proves the extracted service answers exactly as the monolith used to.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const api = request(process.env.PRICING_URL || "http://localhost:3003");
const Q = { pickup_lat: 13.7367, pickup_lng: 100.5626, dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

// Area B: /internal now needs a service token. Tests sign in to Keycloak exactly like the callers do.
const TOKEN_URL = process.env.KEYCLOAK_TOKEN_URL || "http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/token";
async function token(form) {
  const res = await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams(form) });
  const json = await res.json();
  if (!json.access_token) throw new Error(`no token from Keycloak: ${JSON.stringify(json)}`);
  return json.access_token;
}
let tripsServiceToken;
const serviceToken = async () => (tripsServiceToken ??= await token({
  grant_type: "client_credentials", client_id: "trips-service", client_secret: process.env.TRIPS_CLIENT_SECRET,
}));
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

// ---- moved from the monolith: test/pricing.test.js ----

test("GET /pricing/quote returns a positive fare for a normal Sukhumvit trip", async () => {
  const res = await api.get("/pricing/quote").query({
    pickup_lat: 13.7367, pickup_lng: 100.5626, dropoff_lat: 13.73, dropoff_lng: 100.57,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body.fare_cents > 0);
  assert.ok(res.body.distance_km > 0);
  assert.equal(res.body.surge_multiplier, 1.0);
});

test("GET /pricing/quote applies airport surge for a Suvarnabhumi pickup", async () => {
  const res = await api.get("/pricing/quote").query({
    pickup_lat: 13.69, pickup_lng: 100.75, dropoff_lat: 13.73, dropoff_lng: 100.56,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.surge_multiplier, 1.8);
});

test("GET /pricing/quote validates coordinates: missing/out-of-range -> 400", async () => {
  const missing = await api.get("/pricing/quote").query({ pickup_lat: 13.7 });
  assert.equal(missing.status, 400);
  assert.ok(Array.isArray(missing.body.details));

  const outOfRange = await api.get("/pricing/quote").query({ ...Q, pickup_lat: 999 });
  assert.equal(outOfRange.status, 400);
});

// ---- moved from the monolith: test/vehicle-pricing.test.js (catalog + quote parts) ----

test("GET /vehicle-types lists the three seeded classes", async () => {
  const res = await api.get("/vehicle-types");
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 3);
  assert.deepEqual(res.body.map((v) => v.slug).sort(), ["economy", "premium", "xl"]);
  assert.equal(res.body.find((v) => v.slug === "premium").fare_multiplier, 1.6);
});

test("quote defaults to economy and applies the vehicle multiplier; unknown class is 400", async () => {
  const economy = await api.get("/pricing/quote").query(Q);
  assert.equal(economy.status, 200);
  assert.equal(economy.body.vehicle_type, "economy");
  assert.equal(economy.body.vehicle_multiplier, 1);

  const premium = await api.get("/pricing/quote").query({ ...Q, vehicle_type: "premium" });
  assert.equal(premium.body.vehicle_multiplier, 1.6);
  assert.ok(Math.abs(premium.body.fare_cents - economy.body.fare_cents * 1.6) <= 2);

  const unknown = await api.get("/pricing/quote").query({ ...Q, vehicle_type: "spaceship" });
  assert.equal(unknown.status, 400);
});

// ---- new: the internal contract the monolith depends on ----

test("internal catalog returns zones and vehicle types with their fixed ids", async () => {
  const res = await api.get("/internal/catalog").set(bearer(await serviceToken()));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.zones.map((z) => [z.id, z.name]), [
    [1, "Suvarnabhumi Airport"], [2, "Sukhumvit"], [3, "Silom"], [4, "Bangkok Metro"],
  ]);
  assert.deepEqual(res.body.vehicle_types.map((v) => [v.id, v.slug]), [
    [1, "economy"], [2, "premium"], [3, "xl"],
  ]);
});

test("internal locate + fare give exactly the quoted fare (what completion charges)", async () => {
  const quote = await api.get("/pricing/quote").query({ ...Q, vehicle_type: "premium" });
  const located = await api.post("/internal/locate").set(bearer(await serviceToken())).send({ ...Q, vehicle_type: "premium" });
  assert.equal(located.status, 200);
  assert.equal(located.body.vehicle_type_id, 2);
  assert.equal(located.body.fare_cents, quote.body.fare_cents);

  const fare = await api.post("/internal/fare").set(bearer(await serviceToken())).send({
    distance_km: located.body.distance_km,
    zone_id: located.body.zone_id,
    vehicle_type_id: located.body.vehicle_type_id,
  });
  assert.equal(fare.status, 200);
  assert.equal(fare.body.fare_cents, quote.body.fare_cents);
});

test("internal fare rejects a bad body with 400", async () => {
  const res = await api.post("/internal/fare").set(bearer(await serviceToken())).send({ distance_km: "far" });
  assert.equal(res.status, 400);
});

test("responses echo the X-Request-Id they were given", async () => {
  const res = await api.get("/vehicle-types").set("X-Request-Id", "trace-me-123");
  assert.equal(res.headers["x-request-id"], "trace-me-123");
});

// ---- Area B: the internal API checks every caller's token itself ----

test("internal API refuses a request with no token (401)", async () => {
  const res = await api.get("/internal/catalog");
  assert.equal(res.status, 401);
});

test("internal API refuses a forged token (401)", async () => {
  const good = await serviceToken();
  const forged = good.slice(0, -6) + (good.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA");
  const res = await api.get("/internal/catalog").set(bearer(forged));
  assert.equal(res.status, 401);
});

test("internal API refuses a token meant for another audience (401)", async () => {
  // admin-cli is a built-in public client with no pricing-api audience mapper.
  const t = await token({ grant_type: "password", client_id: "admin-cli", username: "nong@example.com", password: "RideHail-2026!" });
  const res = await api.get("/internal/catalog").set(bearer(t));
  assert.equal(res.status, 401);
});

test("internal API refuses a USER's valid login token (403): only services may set fares", async () => {
  const t = await token({
    grant_type: "password", client_id: "monolith", client_secret: process.env.MONOLITH_CLIENT_SECRET,
    username: "nong@example.com", password: "RideHail-2026!",
  });
  const res = await api.post("/internal/fare").set(bearer(t)).send({ distance_km: 1, zone_id: 2, vehicle_type_id: 1 });
  assert.equal(res.status, 403);
});

test("internal API accepts the monolith's own service token", async () => {
  const t = await token({ grant_type: "client_credentials", client_id: "monolith", client_secret: process.env.MONOLITH_CLIENT_SECRET });
  const res = await api.get("/internal/catalog").set(bearer(t));
  assert.equal(res.status, 200);
});

test("public endpoints stay open: no token needed for a quote or the vehicle catalog", async () => {
  assert.equal((await api.get("/vehicle-types")).status, 200);
  assert.equal((await api.get("/pricing/quote").query(Q)).status, 200);
});
