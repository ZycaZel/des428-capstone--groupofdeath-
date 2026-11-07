"use strict";
const { internalAuthHeader } = require("./support-internal-auth"); // Area B

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp, fakeTrips } = require("../test-helpers/app");
const { settle } = require("../test-helpers/settle");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { drainRelay } = require("../test-helpers/relay");
const eventsRepo = require("../src/db/events");
const { getDb } = require("../src/db");

const app = freshApp();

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

  // bid.accepted: the Trips service hands it to our outbox via POST /internal/events.
  const bidAccepted = await request(app).post("/internal/events").set(internalAuthHeader()).send({
    type: "bid.accepted",
    aggregate_type: "trip",
    aggregate_id: 9501,
    payload: { winning_bid_id: 1, winner_driver_id: winner.id, loser_driver_ids: [loser.id], rider_id: rider.id, amount_cents: 15000 },
  });
  assert.equal(bidAccepted.status, 201);

  // trip.completed: written by the settlement, in the same transaction as the money.
  await settle(app, { riderId: rider.id, driverId: winner.id, fareCents: 9000 });

  // review.created: the rider rates a completed trip (trip facts come from the Trips service).
  const trip = fakeTrips.put({ rider_id: rider.id, driver_id: winner.id, status: "completed" });
  const rated = await request(app).post(`/trips/${trip.id}/rating`).set(auth(rider.token)).send({ stars: 5 });
  assert.equal(rated.status, 200);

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
