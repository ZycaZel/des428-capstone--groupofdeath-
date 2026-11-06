"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { getDb } = require("../src/db");
const paymentsRepository = require("../src/modules/payments/repository");

const app = freshApp();

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

// Ledger sum straight from SQL — the source of truth the cached balance_after must match.
function ledgerSum(accountType, accountId) {
  return getDb()
    .prepare(
      `SELECT COALESCE(SUM(CASE direction WHEN 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
       FROM wallet_ledger WHERE account_type = ? AND account_id = ?`
    )
    .get(accountType, accountId).s;
}

function lastBalanceAfter(accountType, accountId) {
  const row = getDb()
    .prepare(
      "SELECT balance_after FROM wallet_ledger WHERE account_type = ? AND account_id = ? ORDER BY id DESC LIMIT 1"
    )
    .get(accountType, accountId);
  return row ? row.balance_after : 0;
}

async function runTrip(rider, driver, vehicleType) {
  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, vehicle_type: vehicleType });
  const tripId = requested.body.id;
  await request(app).post(`/trips/${tripId}/accept`).set(auth(driver.token));
  await request(app).post(`/trips/${tripId}/start`).set(auth(driver.token));
  const completed = await request(app).post(`/trips/${tripId}/complete`).set(auth(driver.token));
  return { tripId, completed: completed.body };
}

test("topup credits the wallet; balance equals the ledger sum", async () => {
  const rider = await registerAndLoginRider(app);

  const topup = await request(app)
    .post("/wallet/topup")
    .set(auth(rider.token))
    .send({ amount_cents: 5000 });
  assert.equal(topup.status, 201);
  assert.equal(topup.body.balance_cents, 5000);

  const wallet = await request(app).get("/wallet").set(auth(rider.token));
  assert.equal(wallet.status, 200);
  assert.equal(wallet.body.balance_cents, 5000);
  assert.equal(wallet.body.entries[0].reason, "topup");
  assert.equal(wallet.body.entries[0].balance_after, 5000);
});

test("topup is idempotent under a repeated Idempotency-Key", async () => {
  const rider = await registerAndLoginRider(app);
  const key = "topup-idem-1";

  const first = await request(app)
    .post("/wallet/topup")
    .set(auth(rider.token))
    .set("Idempotency-Key", key)
    .send({ amount_cents: 2000 });
  assert.equal(first.status, 201);

  const replay = await request(app)
    .post("/wallet/topup")
    .set(auth(rider.token))
    .set("Idempotency-Key", key)
    .send({ amount_cents: 2000 });
  assert.equal(replay.status, 201);

  const wallet = await request(app).get("/wallet").set(auth(rider.token));
  assert.equal(wallet.body.balance_cents, 2000, "the replay must not credit twice");
  assert.equal(wallet.body.entries.length, 1);
});

test("completion credits the driver = round(fare * 0.8) in the completion tx", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const { tripId, completed } = await runTrip(rider, driver, "economy");
  const expectedEarning = Math.round(completed.trip.fare_cents * 0.8);
  assert.equal(completed.driver_earning_cents, expectedEarning);

  const earnings = await request(app).get("/drivers/me/earnings").set(auth(driver.token));
  assert.equal(earnings.status, 200);
  assert.equal(earnings.body.balance_cents, expectedEarning);

  const earningEntry = earnings.body.entries.find((e) => e.reason === "trip_earning");
  assert.ok(earningEntry, "expected a trip_earning ledger row");
  assert.equal(earningEntry.ref_type, "trip");
  assert.equal(earningEntry.ref_id, tripId);
  assert.equal(earningEntry.amount_cents, expectedEarning);
});

test("cancelling a charged trip refunds the rider's ledger", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const requested = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF });
  const tripId = requested.body.id;
  await request(app).post(`/trips/${tripId}/accept`).set(auth(driver.token));

  // Construct a pre-charged payment, then cancel — the refund must land on the rider's ledger.
  paymentsRepository.insertPayment({
    tripId,
    riderId: rider.id,
    amountCents: 4321,
    status: "charged",
    providerRef: "SIM-TEST-PREAUTH",
  });

  const cancelled = await request(app).post(`/trips/${tripId}/cancel`).set(auth(rider.token));
  assert.equal(cancelled.status, 200);
  assert.ok(cancelled.body.refunded_payment);

  const wallet = await request(app).get("/wallet").set(auth(rider.token));
  assert.equal(wallet.body.balance_cents, 4321);
  const refundEntry = wallet.body.entries.find((e) => e.reason === "trip_refund");
  assert.ok(refundEntry);
  assert.equal(refundEntry.amount_cents, 4321);
});

test("reconciliation invariant: last(balance_after) === SUM(±amount) === API balance", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  // A mixed sequence across two completed trips (driver credited each time).
  await runTrip(rider, driver, "economy");
  await runTrip(rider, driver, "premium");

  const sum = ledgerSum("driver", driver.id);
  assert.ok(sum > 0);
  assert.equal(lastBalanceAfter("driver", driver.id), sum);

  const earnings = await request(app).get("/drivers/me/earnings").set(auth(driver.token));
  assert.equal(earnings.body.balance_cents, sum);
});
