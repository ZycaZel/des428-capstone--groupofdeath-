"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { SEED_PASSWORD, ADMIN_EMAIL } = require("../src/db/seed");

const app = freshApp();

const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

test("/admin/login issues an admin token that reaches /admin/*", async () => {
  const login = await request(app)
    .post("/admin/login")
    .send({ email: ADMIN_EMAIL, password: SEED_PASSWORD });
  assert.equal(login.status, 200);
  assert.ok(login.body.token);

  const drivers = await request(app).get("/admin/drivers").set(auth(login.body.token));
  assert.equal(drivers.status, 200);
});

test("a non-admin token hitting /admin/* is 401", async () => {
  const rider = await registerAndLoginRider(app);
  const driver = await registerAndLoginDriver(app);

  const asRider = await request(app).get("/admin/drivers").set(auth(rider.token));
  assert.equal(asRider.status, 401);

  const asDriver = await request(app)
    .post("/admin/drivers/1/approve")
    .set(auth(driver.token));
  assert.equal(asDriver.status, 401);
});

test("an unapproved driver is 403 on accept and on bid; approval flips the gate to 200", async () => {
  const rider = await registerAndLoginRider(app);
  const pending = await registerAndLoginDriver(app, { approved: false });

  // A document uploaded by the pending driver, to prove approval marks it approved too.
  await request(app)
    .post("/drivers/me/documents")
    .set(auth(pending.token))
    .send({ document_slug: "drivers_license", reference: "DL-TEST-1" });

  // Instant trip: accept is gated.
  const instant = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF });
  const acceptDenied = await request(app)
    .post(`/trips/${instant.body.id}/accept`)
    .set(auth(pending.token));
  assert.equal(acceptDenied.status, 403);

  // Bidding trip: bid is gated.
  const bidding = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF, ride_type: "bidding", max_fare_cents: 20000 });
  const bidDenied = await request(app)
    .post(`/trips/${bidding.body.id}/bids`)
    .set(auth(pending.token))
    .send({ amount_cents: 12000 });
  assert.equal(bidDenied.status, 403);

  // Admin approves.
  const adminLogin = await request(app)
    .post("/admin/login")
    .send({ email: ADMIN_EMAIL, password: SEED_PASSWORD });
  const approve = await request(app)
    .post(`/admin/drivers/${pending.id}/approve`)
    .set(auth(adminLogin.body.token));
  assert.equal(approve.status, 200);
  assert.equal(approve.body.approval_status, "approved");

  // Documents are now approved.
  const docs = await request(app).get("/drivers/me/documents").set(auth(pending.token));
  assert.equal(docs.body.approval_status, "approved");
  assert.equal(docs.body.documents.find((d) => d.document_slug === "drivers_license").status, "approved");

  // Accept now succeeds on a fresh instant trip.
  const instant2 = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF });
  const acceptOk = await request(app)
    .post(`/trips/${instant2.body.id}/accept`)
    .set(auth(pending.token));
  assert.equal(acceptOk.status, 200);
});

test("admin reject sets the driver to rejected and keeps the gate closed", async () => {
  const rider = await registerAndLoginRider(app);
  const pending = await registerAndLoginDriver(app, { approved: false });
  const adminLogin = await request(app)
    .post("/admin/login")
    .send({ email: ADMIN_EMAIL, password: SEED_PASSWORD });

  const reject = await request(app)
    .post(`/admin/drivers/${pending.id}/reject`)
    .set(auth(adminLogin.body.token));
  assert.equal(reject.status, 200);
  assert.equal(reject.body.approval_status, "rejected");

  const instant = await request(app)
    .post("/trips")
    .set(auth(rider.token))
    .send({ ...PICKUP, ...DROPOFF });
  const denied = await request(app)
    .post(`/trips/${instant.body.id}/accept`)
    .set(auth(pending.token));
  assert.equal(denied.status, 403);
});
