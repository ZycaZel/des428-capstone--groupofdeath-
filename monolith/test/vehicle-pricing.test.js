"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");

const app = freshApp();

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

test("GET /vehicle-types lists the three seeded classes", async () => {
  const res = await request(app).get("/vehicle-types");
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 3);
  const slugs = res.body.map((v) => v.slug).sort();
  assert.deepEqual(slugs, ["economy", "premium", "xl"]);
  const premium = res.body.find((v) => v.slug === "premium");
  assert.equal(premium.fare_multiplier, 1.6);
});

test("quote defaults to economy and applies the vehicle multiplier", async () => {
  const query = { pickup_lat: 13.7367, pickup_lng: 100.5626, dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

  const economyDefault = await request(app).get("/pricing/quote").query(query);
  assert.equal(economyDefault.status, 200);
  assert.equal(economyDefault.body.vehicle_type, "economy");
  assert.equal(economyDefault.body.vehicle_multiplier, 1);

  const premium = await request(app)
    .get("/pricing/quote")
    .query({ ...query, vehicle_type: "premium" });
  assert.equal(premium.status, 200);
  assert.equal(premium.body.vehicle_multiplier, 1.6);
  // premium fare is economy x 1.6 (allowing for the integer rounding of a whole-cent fare)
  assert.ok(Math.abs(premium.body.fare_cents - economyDefault.body.fare_cents * 1.6) <= 2);
});

test("quote with an unknown vehicle_type is a 400", async () => {
  const res = await request(app).get("/pricing/quote").query({
    pickup_lat: 13.7367,
    pickup_lng: 100.5626,
    dropoff_lat: 13.7278,
    dropoff_lng: 100.5341,
    vehicle_type: "spaceship",
  });
  assert.equal(res.status, 400);
});

test("completing a premium trip charges the multiplied fare", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const premiumQuote = await request(app).get("/pricing/quote").query({
    pickup_lat: PICKUP.pickup_lat,
    pickup_lng: PICKUP.pickup_lng,
    dropoff_lat: DROPOFF.dropoff_lat,
    dropoff_lng: DROPOFF.dropoff_lng,
    vehicle_type: "premium",
  });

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
