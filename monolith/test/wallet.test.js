"use strict";
const { internalAuthHeader } = require("./support-internal-auth"); // Area B

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { getDb } = require("../src/db");
const { settle } = require("../test-helpers/settle");

const app = freshApp();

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

test("settling a completed trip credits the driver round(fare * 0.8) in the same transaction", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const { tripId, status, body } = await settle(app, { riderId: rider.id, driverId: driver.id, fareCents: 12345 });
  assert.equal(status, 201);
  const expectedEarning = Math.round(12345 * 0.8);
  assert.equal(body.driver_earning_cents, expectedEarning);
  assert.equal(body.payment.status, "charged");
  assert.equal(body.payment.amount_cents, 12345);

  const earnings = await request(app).get("/drivers/me/earnings").set(auth(driver.token));
  assert.equal(earnings.status, 200);
  assert.equal(earnings.body.balance_cents, expectedEarning);
  const earningEntry = earnings.body.entries.find((e) => e.reason === "trip_earning");
  assert.ok(earningEntry, "expected a trip_earning ledger row");
  assert.equal(earningEntry.ref_type, "trip");
  assert.equal(earningEntry.ref_id, tripId);
  assert.equal(earningEntry.amount_cents, expectedEarning);
});

test("settling the same trip twice charges and credits ONCE (keyed by trip id)", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const first = await settle(app, { riderId: rider.id, driverId: driver.id, fareCents: 5000 });
  const again = await settle(app, { riderId: rider.id, driverId: driver.id, fareCents: 5000, tripId: first.tripId });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.payment.id, first.body.payment.id);
  assert.equal(ledgerSum("driver", driver.id), Math.round(5000 * 0.8), "credited exactly once");
});

test("cancelling a charged trip refunds the rider's ledger", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const { tripId, body } = await settle(app, { riderId: rider.id, driverId: driver.id, fareCents: 4321 });

  const cancelled = await request(app)
    .post("/internal/trip-cancellations").set(internalAuthHeader())
    .send({ trip_id: tripId, rider_id: rider.id, driver_id: driver.id, cancelled_by: "rider" });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.refunded_payment.id, body.payment.id);
  assert.equal(cancelled.body.refunded_payment.status, "refunded");

  const wallet = await request(app).get("/wallet").set(auth(rider.token));
  assert.equal(wallet.body.balance_cents, 4321);
  const refundEntry = wallet.body.entries.find((e) => e.reason === "trip_refund");
  assert.ok(refundEntry);
  assert.equal(refundEntry.amount_cents, 4321);
});

test("reconciliation invariant: last(balance_after) === SUM(±amount) === API balance", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  await settle(app, { riderId: rider.id, driverId: driver.id, fareCents: 9100 });
  await settle(app, { riderId: rider.id, driverId: driver.id, fareCents: 14560 });

  const sum = ledgerSum("driver", driver.id);
  assert.ok(sum > 0);
  assert.equal(lastBalanceAfter("driver", driver.id), sum);

  const earnings = await request(app).get("/drivers/me/earnings").set(auth(driver.token));
  assert.equal(earnings.body.balance_cents, sum);
});
