"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { dispatchDueScheduledTrips } = require("../src/relay");

const app = freshApp();

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

function future(msFromNow) {
  return new Date(Date.now() + msFromNow).toISOString();
}

test("a future scheduled_at creates a 'scheduled' trip a driver cannot yet accept", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, scheduled_at: future(60 * 60 * 1000) });
  assert.equal(requested.status, 201);
  assert.equal(requested.body.status, "scheduled");

  // A driver cannot accept a scheduled trip (the accept guard requires status='requested').
  const tooEarly = await request(app)
    .post(`/trips/${requested.body.id}/accept`)
    .set(auth(driver.token));
  assert.equal(tooEarly.status, 409);
});

test("manual dispatch flips scheduled -> requested, then a driver can accept", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, scheduled_at: future(60 * 60 * 1000) });
  const tripId = requested.body.id;

  const dispatched = await request(app).post(`/trips/${tripId}/dispatch`).set(auth(rider.token));
  assert.equal(dispatched.status, 200);
  assert.equal(dispatched.body.status, "requested");

  // Dispatching again is a 409 (conditional update, no longer scheduled).
  const again = await request(app).post(`/trips/${tripId}/dispatch`).set(auth(rider.token));
  assert.equal(again.status, 409);

  const accepted = await request(app).post(`/trips/${tripId}/accept`).set(auth(driver.token));
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, "matched");
});

test("dispatchDueScheduledTrips sweeps due scheduled trips to requested", async () => {
  const rider = await registerAndLoginRider(app);

  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, scheduled_at: future(60 * 60 * 1000) });
  const tripId = requested.body.id;

  // Nothing due "now".
  assert.equal(dispatchDueScheduledTrips(new Date().toISOString()), 0);

  // Sweep with a clock two hours ahead — the 1-hour-out trip is now due.
  const swept = dispatchDueScheduledTrips(future(2 * 60 * 60 * 1000));
  assert.ok(swept >= 1);

  const check = await request(app).get(`/trips/${tripId}`).set(auth(rider.token));
  assert.equal(check.body.status, "requested");
});

test("a past scheduled_at is rejected as a 400", async () => {
  const rider = await registerAndLoginRider(app);
  const res = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, scheduled_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal(res.status, 400);
});
