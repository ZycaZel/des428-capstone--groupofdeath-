"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { getDb } = require("../src/db");
const { SEED_PASSWORD, ADMIN_EMAIL } = require("../src/db/seed");
const { settle } = require("../test-helpers/settle");

const app = freshApp();

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

async function adminToken() {
  const res = await request(app)
    .post("/admin/login")
    .send({ email: ADMIN_EMAIL, password: SEED_PASSWORD });
  assert.equal(res.status, 200);
  return res.body.token;
}

// Earn some balance for a fresh driver: a settled trip, exactly what completing one in the Trips
// service does to the monolith's books. Returns the earning.
async function earn(rider, driver) {
  const { body } = await settle(app, { riderId: rider.id, driverId: driver.id, fareCents: 10000 });
  return body.driver_earning_cents;
}

function driverBalance(driverId) {
  return getDb()
    .prepare(
      `SELECT COALESCE(SUM(CASE direction WHEN 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
       FROM wallet_ledger WHERE account_type = 'driver' AND account_id = ?`
    )
    .get(driverId).s;
}

test("a withdrawal debits the ledger immediately", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const earning = await earn(rider, driver);

  const res = await request(app)
    .post("/drivers/me/withdrawals")
    .set(auth(driver.token))
    .send({ amount_cents: 100 });
  assert.equal(res.status, 201);
  assert.equal(res.body.status, "pending");
  assert.equal(driverBalance(driver.id), earning - 100);
});

test("an over-balance withdrawal is a 409 and does not move the ledger", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const earning = await earn(rider, driver);

  const res = await request(app)
    .post("/drivers/me/withdrawals")
    .set(auth(driver.token))
    .send({ amount_cents: earning + 1 });
  assert.equal(res.status, 409);
  assert.equal(driverBalance(driver.id), earning);
});

test("two concurrent full-balance withdrawals: one succeeds, one 409, never negative", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const earning = await earn(rider, driver);

  const [a, b] = await Promise.all([
    request(app).post("/drivers/me/withdrawals").set(auth(driver.token)).send({ amount_cents: earning }),
    request(app).post("/drivers/me/withdrawals").set(auth(driver.token)).send({ amount_cents: earning }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], `expected one 201 and one 409, got ${statuses}`);
  assert.equal(driverBalance(driver.id), 0);
  assert.ok(driverBalance(driver.id) >= 0);
});

test("admin reject appends a compensating reversal that restores the balance", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const earning = await earn(rider, driver);
  const token = await adminToken();

  const requested = await request(app)
    .post("/drivers/me/withdrawals")
    .set(auth(driver.token))
    .send({ amount_cents: earning });
  assert.equal(driverBalance(driver.id), 0);

  const rejected = await request(app)
    .post(`/admin/withdrawals/${requested.body.id}/reject`)
    .set(auth(token));
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, "rejected");
  assert.equal(driverBalance(driver.id), earning, "reversal restores the held funds");
});

test("admin approve leaves the hold in place", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);
  const earning = await earn(rider, driver);
  const token = await adminToken();

  const requested = await request(app)
    .post("/drivers/me/withdrawals")
    .set(auth(driver.token))
    .send({ amount_cents: 100 });

  const approved = await request(app)
    .post(`/admin/withdrawals/${requested.body.id}/approve`)
    .set(auth(token));
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, "approved");
  assert.equal(driverBalance(driver.id), earning - 100, "approve does not return the held funds");
});
