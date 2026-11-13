// Whole-system tests THROUGH THE GATEWAY, exactly as a browser or the mobile app uses the system:
//   docker compose run --rm e2e-test
// They prove the cut-over: the same web addresses now reach three services (monolith, Trips,
// Pricing) and a trip still flows end to end, money and notifications included.
"use strict";

// Area B: Trips' /internal API wants the MONOLITH's service token (the only allowed caller).
let monolithToken;
function monolithAuthHeader() {
  if (monolithToken === undefined) {
    const fetchToken =
      'const b=new URLSearchParams({grant_type:"client_credentials",client_id:"monolith",client_secret:process.env.MONOLITH_CLIENT_SECRET||""});' +
      'fetch(process.env.KEYCLOAK_TOKEN_URL,{method:"POST",body:b}).then(r=>r.json()).then(j=>process.stdout.write(j.access_token||""))';
    monolithToken = require("node:child_process").execFileSync(process.execPath, ["-e", fetchToken]).toString().trim();
    if (monolithToken.length === 0) throw new Error("could not get a monolith service token");
  }
  return { Authorization: `Bearer ${monolithToken}` };
}

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const request = require("supertest");

const BASE = process.env.BASE_URL || "http://localhost:8080";
const gw = request(BASE);
const tripsInternal = request(process.env.TRIPS_INTERNAL_URL || "http://localhost:3001");

const PASSWORD = "RideHail-2026!";
const ROUTE = { pickup_lat: 13.7367, pickup_lng: 100.5626, dropoff_lat: 13.7278, dropoff_lng: 100.5341 };
const TRIP = { pickup_addr: "Terminal 21, Sukhumvit", dropoff_addr: "Silom Complex", ...ROUTE };
const auth = (t) => ({ Authorization: `Bearer ${t}` });

async function login(path, email) {
  const res = await gw.post(path).send({ email, password: PASSWORD });
  assert.equal(res.status, 200, `login ${email}`);
  return res.body.token;
}

async function newRider() {
  const email = `e2e-${randomUUID()}@example.com`;
  const reg = await gw.post("/riders").send({ email, password: "E2ePass123", name: "E2E Rider" });
  assert.equal(reg.status, 201);
  const res = await gw.post("/riders/login").send({ email, password: "E2ePass123" });
  return { id: reg.body.id, token: res.body.token };
}

// The monolith's relay delivers notifications every second: poll instead of sleeping blindly.
async function eventually(check, { timeoutMs = 8000, everyMs = 250 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > until) return result;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

test("happy path through the gateway: quote -> request -> accept -> start -> complete -> pay -> rate -> notify", async () => {
  const rider = await newRider();
  const driverToken = await login("/drivers/login", "kiat@example.com"); // seeded, pre-approved, premium

  // Pricing service, via the gateway
  const quote = await gw.get("/pricing/quote").query({ ...ROUTE, vehicle_type: "premium" });
  assert.equal(quote.status, 200);

  // Trips service, via the gateway
  const requested = await gw.post("/trips").set(auth(rider.token)).set("X-Request-Id", "e2e-happy-1").send({ ...TRIP, vehicle_type: "premium" });
  assert.equal(requested.status, 201);
  assert.equal(requested.body.status, "requested");
  const tripId = requested.body.id;

  const earningsBefore = await gw.get("/drivers/me/earnings").set(auth(driverToken));
  const reviewsBefore = ((await gw.get("/notifications?size=100").set(auth(driverToken))).body || [])
    .filter((n) => n.type === "review.received").length;

  assert.equal((await gw.post(`/trips/${tripId}/accept`).set(auth(driverToken))).status, 200);
  assert.equal((await gw.post(`/trips/${tripId}/start`).set(auth(driverToken))).status, 200);
  const done = await gw.post(`/trips/${tripId}/complete`).set(auth(driverToken));
  assert.equal(done.status, 200);
  assert.equal(done.body.trip.status, "completed");
  assert.equal(done.body.trip.fare_cents, quote.body.fare_cents, "charged exactly what Pricing quoted");
  assert.equal(done.body.payment.amount_cents, quote.body.fare_cents);

  // Money, in the monolith, via the gateway
  const earningsAfter = await gw.get("/drivers/me/earnings").set(auth(driverToken));
  assert.equal(earningsAfter.body.balance_cents - earningsBefore.body.balance_cents, done.body.driver_earning_cents);
  assert.equal((await gw.get(`/payments/${done.body.payment.id}`).set(auth(rider.token))).status, 200);
  assert.equal((await gw.get(`/payments/${done.body.payment.id}`).set(auth(driverToken))).status, 200, "driver check asks Trips");

  // Rating: /trips/:id/rating is routed to the MONOLITH (nginx regex), which checks the trip with Trips
  const rated = await gw.post(`/trips/${tripId}/rating`).set(auth(rider.token)).send({ stars: 5, comment: "Smooth" });
  assert.equal(rated.status, 200);
  assert.equal((await gw.post(`/trips/${tripId}/rating`).set(auth(rider.token)).send({ stars: 4 })).status, 409);

  // Notifications: trip.completed + review.created flow through the monolith's outbox relay.
  // (Review notifications carry no trip id - unchanged monolith behaviour - so we count them.)
  const notified = await eventually(async () => {
    const res = await gw.get("/notifications?size=100").set(auth(driverToken));
    const list = res.body || [];
    const paid = list.some((n) => n.type === "trip.paid" && n.trip_id === tripId);
    const reviews = list.filter((n) => n.type === "review.received").length;
    return paid && reviews > reviewsBefore;
  });
  assert.ok(notified, "driver should be notified of the payment and the review");

  // The lifecycle log lives in the Trips database
  const events = await tripsInternal.get(`/internal/trips/${tripId}/events`).set(monolithAuthHeader());
  assert.deepEqual(events.body.map((e) => e.type), ["trip.requested", "trip.matched", "trip.enroute", "trip.completed"]);
});

test("bidding through the gateway: bid, accept, the fare is the bid, the loser is told", async () => {
  const rider = await newRider();
  const kiat = await login("/drivers/login", "kiat@example.com");
  const preecha = await login("/drivers/login", "preecha@example.com");

  const trip = await gw.post("/trips").set(auth(rider.token)).send({ ...TRIP, ride_type: "bidding", max_fare_cents: 20000 });
  assert.equal(trip.status, 201);
  assert.equal(trip.body.status, "bidding");
  const win = await gw.post(`/trips/${trip.body.id}/bids`).set(auth(kiat)).send({ amount_cents: 15000 });
  const lose = await gw.post(`/trips/${trip.body.id}/bids`).set(auth(preecha)).send({ amount_cents: 16000 });
  assert.equal(win.status, 201);
  assert.equal(lose.status, 201);

  const mine = await gw.get("/drivers/me/bids").set(auth(kiat));
  assert.ok(mine.body.some((b) => b.id === win.body.id), "GET /drivers/me/bids is served by Trips");

  const accepted = await gw.post(`/trips/${trip.body.id}/bids/${win.body.id}/accept`).set(auth(rider.token));
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.trip.fare_cents, 15000);

  const told = await eventually(async () => {
    const res = await gw.get("/notifications").set(auth(preecha));
    return (res.body || []).some((n) => n.trip_id === trip.body.id && n.type === "bid.lost");
  });
  assert.ok(told, "the losing driver is notified (bid.accepted -> monolith outbox -> relay)");
});

test("the browser journey still works: rider requests in the web form, driver works it in the web pages", async () => {
  const riderBrowser = request.agent(BASE);
  const email = `web-${randomUUID()}@example.com`;
  const reg = await riderBrowser.post("/register").type("form").send({ name: "Web Rider", email, password: "WebPass123" });
  assert.equal(reg.status, 303);

  const created = await riderBrowser.post("/web/trips").type("form").send({ ...TRIP, vehicle_type: "economy" });
  assert.equal(created.status, 303);
  assert.match(created.headers.location, /^\/my\/trips\/\d+$/);
  const tripId = created.headers.location.split("/").pop();
  const page = await riderBrowser.get(created.headers.location);
  assert.equal(page.status, 200);
  assert.match(page.text, /requested/);

  const driverBrowser = request.agent(BASE);
  assert.equal((await driverBrowser.post("/driver/login").type("form").send({ email: "kiat@example.com", password: PASSWORD })).status, 303);
  for (const step of ["accept", "start", "complete"]) {
    const res = await driverBrowser.post(`/driver/trips/${tripId}/${step}`).type("form").send({});
    assert.equal(res.status, 303, step);
    assert.equal(res.headers.location, `/driver/trips/${tripId}`, `${step} should succeed (redirect back to the trip)`);
  }
  const driverPage = await driverBrowser.get(`/driver/trips/${tripId}`);
  assert.equal(driverPage.status, 200);
  assert.match(driverPage.text, /completed/);

  const adminBrowser = request.agent(BASE);
  await adminBrowser.post("/admin/login").type("form").send({ email: "admin@example.com", password: PASSWORD });
  const allTrips = await adminBrowser.get("/admin/all-trips");
  assert.equal(allTrips.status, 200);
  assert.match(allTrips.text, new RegExp(`${tripId}`), "admin sees the trip (listed by Trips)");
});

test("the gateway hides service-to-service endpoints from the outside", async () => {
  assert.equal((await gw.get("/internal/trips/1").set(monolithAuthHeader())).status, 404);
  assert.equal((await gw.post("/internal/settlements").set(monolithAuthHeader()).send({})).status, 404);
});

test("a bad or missing token is refused by the Trips service itself", async () => {
  assert.equal((await gw.get("/trips")).status, 401);
  assert.equal((await gw.get("/trips").set("Authorization", "Bearer not-a-jwt")).status, 401);
});
