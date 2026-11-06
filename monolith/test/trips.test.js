// The core lifecycle suite. Deliberately one top-level test with sequential `await t.test(...)`
// subtests: trip ids are AUTOINCREMENT and this file's very first trip creation MUST land on
// config.firstTripId (7001), and later subtests build on state earlier ones created (a matched
// trip to start, an enroute trip to complete, a completed trip to rate...). Sequential subtests
// make that dependency chain explicit instead of leaning on the test runner's default ordering.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { drainRelay } = require("../test-helpers/relay");
const { getDb } = require("../src/db");
const paymentsRepository = require("../src/modules/payments/repository");

const app = freshApp();

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

test("trip lifecycle", async (t) => {
  let riderA, riderB, driverA, driverB;

  await t.test("setup: two riders, two drivers", async () => {
    riderA = await registerAndLoginRider(app, { name: "Rider A" });
    riderB = await registerAndLoginRider(app, { name: "Rider B" });
    driverA = await registerAndLoginDriver(app, { name: "Driver A" });
    driverB = await registerAndLoginDriver(app, { name: "Driver B" });
  });

  await t.test("GET /trips requires auth", async () => {
    const noAuth = await request(app).get("/trips");
    assert.equal(noAuth.status, 401);

    const badAuth = await request(app).get("/trips").set("Authorization", "Bearer garbage");
    assert.equal(badAuth.status, 401);
  });

  let tripT1;
  await t.test("requesting the first trip in a fresh boot returns id 7001", async () => {
    const res = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .send({ ...PICKUP, ...DROPOFF });
    assert.equal(res.status, 201);
    assert.equal(res.body.id, 7001);
    assert.equal(res.headers.location, "/trips/7001");
    assert.equal(res.body.status, "requested");
    tripT1 = res.body;
  });

  await t.test("POST /trips validation: missing dropoff fields -> 400", async () => {
    const res = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .send({ ...PICKUP });
    assert.equal(res.status, 400);
    assert.ok(Array.isArray(res.body.details));
  });

  await t.test("malformed JSON body -> 400, not a crash", async () => {
    const res = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .set("Content-Type", "application/json")
      .send('{"pickup_addr": "oops"');
    assert.equal(res.status, 400);
  });

  let tripT2;
  await t.test("idempotent request: repeated Idempotency-Key returns the same trip, no duplicate", async () => {
    const key = "req-idem-key-1";
    const body = { ...PICKUP, ...DROPOFF, pickup_addr: "Idempotent Pickup" };

    const first = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .set("Idempotency-Key", key)
      .send(body);
    assert.equal(first.status, 201);
    tripT2 = first.body;

    const replay = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .set("Idempotency-Key", key)
      .send(body);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id, tripT2.id, "replay must return the same trip id");

    const list = await request(app).get("/trips?size=50").set(auth(riderA.token));
    assert.equal(list.headers["x-total-count"], "2", "the replay must not have created a second trip");
  });

  let tripT3;
  await t.test("driver accept is a lost-update race: exactly one 200, one 409", async () => {
    const requested = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .send({ ...PICKUP, ...DROPOFF, pickup_addr: "Race Pickup" });
    tripT3 = requested.body;

    const [resA, resB] = await Promise.all([
      request(app).post(`/trips/${tripT3.id}/accept`).set(auth(driverA.token)),
      request(app).post(`/trips/${tripT3.id}/accept`).set(auth(driverB.token)),
    ]);

    const statuses = [resA.status, resB.status].sort();
    assert.deepEqual(statuses, [200, 409], `expected one 200 and one 409, got ${statuses}`);

    const winner = resA.status === 200 ? resA.body : resB.body;
    const check = await request(app).get(`/trips/${tripT3.id}`).set(auth(riderA.token));
    assert.equal(check.body.status, "matched");
    assert.equal(check.body.driver_id, winner.driver_id);
  });

  let tripT4;
  await t.test("idempotent accept: repeated key replays; a second driver still gets 409", async () => {
    const requested = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .send({ ...PICKUP, ...DROPOFF, pickup_addr: "Accept Idempotency Pickup" });
    tripT4 = requested.body;

    const key = "accept-idem-key-1";
    const first = await request(app)
      .post(`/trips/${tripT4.id}/accept`)
      .set(auth(driverA.token))
      .set("Idempotency-Key", key);
    assert.equal(first.status, 200);

    const replay = await request(app)
      .post(`/trips/${tripT4.id}/accept`)
      .set(auth(driverA.token))
      .set("Idempotency-Key", key);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.matched_at, first.body.matched_at);

    const otherDriver = await request(app)
      .post(`/trips/${tripT4.id}/accept`)
      .set(auth(driverB.token));
    assert.equal(otherDriver.status, 409);

    tripT4 = first.body;
  });

  await t.test("start -> complete: fare charged, trip.completed event recorded", async () => {
    const wrongDriver = await request(app)
      .post(`/trips/${tripT4.id}/start`)
      .set(auth(driverB.token));
    assert.equal(wrongDriver.status, 403);

    const tooEarly = await request(app)
      .post(`/trips/${tripT4.id}/complete`)
      .set(auth(driverA.token));
    assert.equal(tooEarly.status, 409, "cannot complete a trip that has not started");

    const started = await request(app)
      .post(`/trips/${tripT4.id}/start`)
      .set(auth(driverA.token));
    assert.equal(started.status, 200);
    assert.equal(started.body.status, "enroute");

    const illegalRestart = await request(app)
      .post(`/trips/${tripT4.id}/start`)
      .set(auth(driverA.token));
    assert.equal(illegalRestart.status, 409);

    const completed = await request(app)
      .post(`/trips/${tripT4.id}/complete`)
      .set(auth(driverA.token));
    assert.equal(completed.status, 200);
    assert.equal(completed.body.trip.status, "completed");
    assert.ok(completed.body.trip.fare_cents > 0);
    assert.equal(completed.body.payment.status, "charged");
    assert.equal(completed.body.payment.amount_cents, completed.body.trip.fare_cents);

    tripT4 = completed.body.trip;

    const event = getDb()
      .prepare("SELECT * FROM trip_events WHERE trip_id = ? AND type = 'trip.completed'")
      .get(tripT4.id);
    assert.ok(event, "expected a trip.completed domain event to be recorded");
    const payload = JSON.parse(event.payload_json);
    assert.equal(payload.fare_cents, tripT4.fare_cents);

    const paymentAsRider = await request(app)
      .get(`/payments/${completed.body.payment.id}`)
      .set(auth(riderA.token));
    assert.equal(paymentAsRider.status, 200);

    const paymentAsDriver = await request(app)
      .get(`/payments/${completed.body.payment.id}`)
      .set(auth(driverA.token));
    assert.equal(paymentAsDriver.status, 200);

    const paymentAsStranger = await request(app)
      .get(`/payments/${completed.body.payment.id}`)
      .set(auth(riderB.token));
    assert.equal(paymentAsStranger.status, 403);
  });

  await t.test("cancel: requested trip with no charge -> cancelled, no refund", async () => {
    const requested = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .send({ ...PICKUP, ...DROPOFF, pickup_addr: "Plain Cancel Pickup" });

    const cancelled = await request(app)
      .post(`/trips/${requested.body.id}/cancel`)
      .set(auth(riderA.token));
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.trip.status, "cancelled");
    assert.equal(cancelled.body.refunded_payment, null);
  });

  await t.test("cancel: a matched trip with an already-charged payment is refunded", async () => {
    const requested = await request(app)
      .post("/trips")
      .set(auth(riderA.token))
      .send({ ...PICKUP, ...DROPOFF, pickup_addr: "Refund Pickup" });
    const tripId = requested.body.id;

    const accepted = await request(app)
      .post(`/trips/${tripId}/accept`)
      .set(auth(driverA.token));
    assert.equal(accepted.status, 200);

    // Simulate a payment that was already charged against this (still pre-completion) trip —
    // the state machine's own happy path never produces this, but the business rule ("refund
    // payment if already charged") explicitly anticipates it, so this constructs that precise
    // precondition directly and drives the real HTTP cancel endpoint against it.
    const paymentId = paymentsRepository.insertPayment({
      tripId,
      riderId: riderA.id,
      amountCents: 12345,
      status: "charged",
      providerRef: "SIM-TEST-PREAUTH",
    });

    const cancelled = await request(app).post(`/trips/${tripId}/cancel`).set(auth(riderA.token));
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.trip.status, "cancelled");
    assert.ok(cancelled.body.refunded_payment);
    assert.equal(cancelled.body.refunded_payment.id, paymentId);
    assert.equal(cancelled.body.refunded_payment.status, "refunded");

    const reread = await request(app).get(`/payments/${paymentId}`).set(auth(riderA.token));
    assert.equal(reread.body.status, "refunded");
  });

  await t.test("cancel is illegal once a trip is completed -> 409", async () => {
    const res = await request(app).post(`/trips/${tripT4.id}/cancel`).set(auth(riderA.token));
    assert.equal(res.status, 409);
  });

  await t.test("rating: 200 once, 409 on a duplicate, 409 before completion, 400 on bad stars", async () => {
    const notCompletedYet = await request(app)
      .post(`/trips/${tripT3.id}/rating`)
      .set(auth(riderA.token))
      .send({ stars: 5 });
    assert.equal(notCompletedYet.status, 409);

    const badStars = await request(app)
      .post(`/trips/${tripT4.id}/rating`)
      .set(auth(riderA.token))
      .send({ stars: 6 });
    assert.equal(badStars.status, 400);

    const first = await request(app)
      .post(`/trips/${tripT4.id}/rating`)
      .set(auth(riderA.token))
      .send({ stars: 5, comment: "Great ride" });
    assert.equal(first.status, 200);
    assert.equal(first.body.stars, 5);

    const duplicate = await request(app)
      .post(`/trips/${tripT4.id}/rating`)
      .set(auth(riderA.token))
      .send({ stars: 3 });
    assert.equal(duplicate.status, 409);

    // The rating aggregate now flows through the outbox relay instead of being updated inline, so
    // drive the relay before asserting on the driver's rolling average. (This is the one existing
    // assertion the inline->outbox move required touching — coverage is unchanged; it now honestly
    // reflects the eventually-consistent recompute, itself a course teaching point.)
    drainRelay();

    const driverMe = await request(app).get("/drivers/me").set(auth(driverA.token));
    assert.equal(driverMe.body.rating_count, 1);
    assert.equal(driverMe.body.rating_avg, 5);

    const driverRatings = await request(app).get(`/drivers/${driverA.id}/ratings`);
    assert.equal(driverRatings.status, 200);
    assert.equal(driverRatings.body.length, 1);
    assert.equal(driverRatings.headers["x-total-count"], "1");
  });

  await t.test("GET /trips is paginated with X-Total-Count / X-Page headers", async () => {
    const page1 = await request(app).get("/trips?page=1&size=2").set(auth(riderA.token));
    assert.equal(page1.status, 200);
    assert.equal(page1.body.length, 2);
    assert.equal(page1.headers["x-total-count"], "6");
    assert.equal(page1.headers["x-page"], "1");

    const page3 = await request(app).get("/trips?page=3&size=2").set(auth(riderA.token));
    assert.equal(page3.body.length, 2);
    assert.equal(page3.headers["x-page"], "3");
  });

  await t.test("GET /trips/:id is participant-only", async () => {
    const stranger = await request(app).get(`/trips/${tripT1.id}`).set(auth(riderB.token));
    assert.equal(stranger.status, 403);

    const unassignedDriver = await request(app)
      .get(`/trips/${tripT1.id}`)
      .set(auth(driverB.token));
    assert.equal(unassignedDriver.status, 403);

    const owner = await request(app).get(`/trips/${tripT1.id}`).set(auth(riderA.token));
    assert.equal(owner.status, 200);

    const missing = await request(app).get("/trips/999999").set(auth(riderA.token));
    assert.equal(missing.status, 404);
  });
});
