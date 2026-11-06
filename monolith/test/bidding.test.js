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

async function newBiddingTrip(rider, maxFareCents = 20000) {
  const res = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, ride_type: "bidding", max_fare_cents: maxFareCents });
  assert.equal(res.status, 201, "bidding trip should be created");
  assert.equal(res.body.status, "bidding");
  assert.equal(res.body.fare_cents, null);
  return res.body;
}

test("a bidding trip starts in the 'bidding' status with no fare", async () => {
  const rider = await registerAndLoginRider(app);
  await newBiddingTrip(rider);
});

test("two concurrent accepts of different bids yield exactly one winner", async () => {
  const rider = await registerAndLoginRider(app);
  const d1 = await registerAndLoginDriver(app, { name: "D1" });
  const d2 = await registerAndLoginDriver(app, { name: "D2" });
  const trip = await newBiddingTrip(rider);

  const bid1 = await request(app)
    .post(`/trips/${trip.id}/bids`)
    .set(auth(d1.token))
    .send({ amount_cents: 15000 });
  const bid2 = await request(app)
    .post(`/trips/${trip.id}/bids`)
    .set(auth(d2.token))
    .send({ amount_cents: 12000 });
  assert.equal(bid1.status, 201);
  assert.equal(bid2.status, 201);

  const [a, b] = await Promise.all([
    request(app).post(`/trips/${trip.id}/bids/${bid1.body.id}/accept`).set(auth(rider.token)),
    request(app).post(`/trips/${trip.id}/bids/${bid2.body.id}/accept`).set(auth(rider.token)),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], `expected one 200 and one 409, got ${statuses}`);

  const check = await request(app).get(`/trips/${trip.id}`).set(auth(rider.token));
  assert.equal(check.body.status, "matched");
  // fare is the winning bid; exactly one bid is accepted, the other rejected.
  const bids = await request(app).get(`/trips/${trip.id}/bids`).set(auth(rider.token));
  const accepted = bids.body.filter((x) => x.status === "accepted");
  const rejected = bids.body.filter((x) => x.status === "rejected");
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(check.body.fare_cents, accepted[0].amount_cents);
  assert.equal(check.body.driver_id, accepted[0].driver_id);
});

test("accept-vs-withdraw on one bid: exactly one side wins", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const trip = await newBiddingTrip(rider);

  const bid = await request(app)
    .post(`/trips/${trip.id}/bids`)
    .set(auth(driver.token))
    .send({ amount_cents: 10000 });

  const [accept, withdraw] = await Promise.all([
    request(app).post(`/trips/${trip.id}/bids/${bid.body.id}/accept`).set(auth(rider.token)),
    request(app).post(`/trips/${trip.id}/bids/${bid.body.id}/withdraw`).set(auth(driver.token)),
  ]);
  const statuses = [accept.status, withdraw.status].sort();
  assert.deepEqual(statuses, [200, 409], `expected one 200 and one 409, got ${statuses}`);
});

test("duplicate bid by the same driver is a 409", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const trip = await newBiddingTrip(rider);

  const first = await request(app)
    .post(`/trips/${trip.id}/bids`)
    .set(auth(driver.token))
    .send({ amount_cents: 9000 });
  assert.equal(first.status, 201);

  const dup = await request(app)
    .post(`/trips/${trip.id}/bids`)
    .set(auth(driver.token))
    .send({ amount_cents: 8000 });
  assert.equal(dup.status, 409);
});

test("a bid over the rider's max fare is a 400", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const trip = await newBiddingTrip(rider, 10000);

  const res = await request(app)
    .post(`/trips/${trip.id}/bids`)
    .set(auth(driver.token))
    .send({ amount_cents: 10001 });
  assert.equal(res.status, 400);
});

test("an unapproved driver cannot bid (403)", async () => {
  const rider = await registerAndLoginRider(app);
  const pending = await registerAndLoginDriver(app, { approved: false });
  const trip = await newBiddingTrip(rider);

  const res = await request(app)
    .post(`/trips/${trip.id}/bids`)
    .set(auth(pending.token))
    .send({ amount_cents: 9000 });
  assert.equal(res.status, 403);
});
