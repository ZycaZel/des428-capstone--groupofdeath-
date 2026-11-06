"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { drainRelay } = require("../test-helpers/relay");
const eventsRepo = require("../src/db/events");
const { getDb } = require("../src/db");

const app = freshApp();

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

function notificationTypes(role, id) {
  return getDb()
    .prepare("SELECT type FROM notifications WHERE recipient_role = ? AND recipient_id = ?")
    .all(role, id)
    .map((r) => r.type);
}

test("claiming an event succeeds exactly once", () => {
  const id = eventsRepo.insertEvent("test.only", "trip", 1, { hello: "world" });
  const now = new Date().toISOString();
  assert.equal(eventsRepo.claim(id, now), 1, "first claim wins");
  assert.equal(eventsRepo.claim(id, now), 0, "second claim is a no-op");
});

test("runRelayOnce fans out notifications for bid.accepted, trip.completed and review.created", async () => {
  const rider = await registerAndLoginRider(app);
  const winner = await registerAndLoginDriver(app, { name: "Winner" });
  const loser = await registerAndLoginDriver(app, { name: "Loser" });

  // Bidding: winner and loser both bid; rider accepts the winner -> bid.accepted event.
  const bidding = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, ride_type: "bidding", max_fare_cents: 20000 });
  const wBid = await request(app)
    .post(`/trips/${bidding.body.id}/bids`)
    .set(auth(winner.token))
    .send({ amount_cents: 15000 });
  await request(app)
    .post(`/trips/${bidding.body.id}/bids`)
    .set(auth(loser.token))
    .send({ amount_cents: 12000 });
  const accept = await request(app)
    .post(`/trips/${bidding.body.id}/bids/${wBid.body.id}/accept`)
    .set(auth(rider.token));
  assert.equal(accept.status, 200);

  // Instant trip completed by the winner -> trip.completed event; then rider reviews -> review.created.
  const instant = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF });
  await request(app).post(`/trips/${instant.body.id}/accept`).set(auth(winner.token));
  await request(app).post(`/trips/${instant.body.id}/start`).set(auth(winner.token));
  await request(app).post(`/trips/${instant.body.id}/complete`).set(auth(winner.token));
  await request(app)
    .post(`/trips/${instant.body.id}/rating`)
    .set(auth(rider.token))
    .send({ stars: 5 });

  const processed = drainRelay();
  assert.ok(processed >= 3, `expected at least 3 events processed, got ${processed}`);

  const winnerTypes = notificationTypes("driver", winner.id);
  assert.ok(winnerTypes.includes("bid.won"), "winner should be notified their bid won");
  assert.ok(winnerTypes.includes("trip.paid"), "winner should be notified of payment");
  assert.ok(winnerTypes.includes("review.received"), "winner should be notified of the review");

  const loserTypes = notificationTypes("driver", loser.id);
  assert.ok(loserTypes.includes("bid.lost"), "loser should be notified their bid lost");

  // Idempotent: a second drain claims nothing.
  const { runRelayOnce } = require("../src/relay");
  assert.equal(runRelayOnce(), 0);
});
