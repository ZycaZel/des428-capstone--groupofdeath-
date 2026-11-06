"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { drainRelay } = require("../test-helpers/relay");
const { runRelayOnce } = require("../src/relay");
const { getDb } = require("../src/db");

const app = freshApp();

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

async function completedTrip(rider, driver) {
  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF });
  const tripId = requested.body.id;
  await request(app).post(`/trips/${tripId}/accept`).set(auth(driver.token));
  await request(app).post(`/trips/${tripId}/start`).set(auth(driver.token));
  await request(app).post(`/trips/${tripId}/complete`).set(auth(driver.token));
  return tripId;
}

function reviewEventCount() {
  return getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'review.created'").get().n;
}

test("rating a non-completed trip is 409; bad stars is 400", async () => {
  const rider = await registerAndLoginRider(app);
  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF });

  const tooEarly = await request(app)
    .post(`/trips/${requested.body.id}/rating`)
    .set(auth(rider.token))
    .send({ stars: 5 });
  assert.equal(tooEarly.status, 409);

  const driver = await registerAndLoginDriver(app);
  const tripId = await completedTrip(rider, driver);
  const badStars = await request(app)
    .post(`/trips/${tripId}/rating`)
    .set(auth(rider.token))
    .send({ stars: 6 });
  assert.equal(badStars.status, 400);
});

test("two-way reviews: aggregates update only after the relay drains; events claimed once", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const tripId = await completedTrip(rider, driver);

  // Rider -> driver, once.
  const r1 = await request(app)
    .post(`/trips/${tripId}/rating`)
    .set(auth(rider.token))
    .send({ stars: 5, comment: "great" });
  assert.equal(r1.status, 200);
  const r1dup = await request(app)
    .post(`/trips/${tripId}/rating`)
    .set(auth(rider.token))
    .send({ stars: 3 });
  assert.equal(r1dup.status, 409);

  // Driver -> rider, once.
  const d1 = await request(app)
    .post(`/trips/${tripId}/driver-rating`)
    .set(auth(driver.token))
    .send({ stars: 4, comment: "polite" });
  assert.equal(d1.status, 200);
  const d1dup = await request(app)
    .post(`/trips/${tripId}/driver-rating`)
    .set(auth(driver.token))
    .send({ stars: 2 });
  assert.equal(d1dup.status, 409);

  // Two review.created events are queued.
  assert.equal(reviewEventCount(), 2);

  // Aggregates are UNCHANGED before the relay runs.
  const driverBefore = await request(app).get("/drivers/me").set(auth(driver.token));
  assert.equal(driverBefore.body.rating_count, 0);
  assert.equal(driverBefore.body.rating_avg, 0);
  const riderBefore = await request(app).get("/riders/me").set(auth(rider.token));
  assert.equal(riderBefore.body.rating_count, 0);
  assert.equal(riderBefore.body.rating_avg, 0);

  // Drain the outbox.
  drainRelay();

  const driverAfter = await request(app).get("/drivers/me").set(auth(driver.token));
  assert.equal(driverAfter.body.rating_count, 1);
  assert.equal(driverAfter.body.rating_avg, 5);
  const riderAfter = await request(app).get("/riders/me").set(auth(rider.token));
  assert.equal(riderAfter.body.rating_count, 1);
  assert.equal(riderAfter.body.rating_avg, 4);

  // Every event was claimed exactly once — a further tick processes nothing.
  assert.equal(runRelayOnce(), 0);

  // Public rider ratings endpoint mirrors /drivers/:id/ratings.
  const riderRatings = await request(app).get(`/riders/${rider.id}/ratings`);
  assert.equal(riderRatings.status, 200);
  assert.equal(riderRatings.body.length, 1);
  assert.equal(riderRatings.headers["x-total-count"], "1");
});
