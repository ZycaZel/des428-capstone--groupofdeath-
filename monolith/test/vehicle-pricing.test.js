// The catalog and quote tests that used to live here moved with the code to the Pricing service
// (services/pricing/test/pricing.test.js). What stays is the part that crosses the new seam:
// a premium trip completed in the monolith must charge exactly what Pricing quoted.
// Needs the Pricing service running: PRICING_URL (default http://localhost:3003).
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");

const app = freshApp();
const pricing = request(process.env.PRICING_URL || "http://localhost:3003");

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

test("completing a premium trip charges the fare the Pricing service quoted", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const premiumQuote = await pricing.get("/pricing/quote").query({
    pickup_lat: PICKUP.pickup_lat,
    pickup_lng: PICKUP.pickup_lng,
    dropoff_lat: DROPOFF.dropoff_lat,
    dropoff_lng: DROPOFF.dropoff_lng,
    vehicle_type: "premium",
  });
  assert.equal(premiumQuote.status, 200);

  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, vehicle_type: "premium" });
  assert.equal(requested.status, 201);
  const tripId = requested.body.id;

  await request(app).post(`/trips/${tripId}/accept`).set(auth(driver.token));
  await request(app).post(`/trips/${tripId}/start`).set(auth(driver.token));
  const completed = await request(app).post(`/trips/${tripId}/complete`).set(auth(driver.token));

  assert.equal(completed.status, 200);
  assert.equal(completed.body.payment.amount_cents, premiumQuote.body.fare_cents);
  assert.equal(completed.body.trip.fare_cents, premiumQuote.body.fare_cents);
});

test("requesting a trip with an unknown vehicle class is a 400 (Pricing says so)", async () => {
  const rider = await registerAndLoginRider(app);
  const res = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, vehicle_type: "spaceship" });
  assert.equal(res.status, 400);
});
