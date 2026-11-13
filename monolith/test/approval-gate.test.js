"use strict";
const { internalAuthHeader } = require("./support-internal-auth"); // Area B

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");
const { SEED_PASSWORD, ADMIN_EMAIL } = require("../src/db/seed");

const app = freshApp();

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

// The gate itself (403 on accept / bid) is enforced by the Trips service, which asks us
// GET /internal/drivers/:id. These tests check the answer we give it; the 403s are checked in
// services/trips/test (end to end).
function gate(driverId) {
  return request(app).get(`/internal/drivers/${driverId}`).set(internalAuthHeader());
}

test("an unapproved driver reads as pending to Trips; admin approval flips the gate", async () => {
  const pending = await registerAndLoginDriver(app, { approved: false });

  // A document uploaded by the pending driver, to prove approval marks it approved too.
  await request(app)
    .post("/drivers/me/documents")
    .set(auth(pending.token))
    .send({ document_slug: "drivers_license", reference: "DL-TEST-1" });

  const before = await gate(pending.id);
  assert.equal(before.status, 200);
  assert.equal(before.body.approval_status, "pending");

  const adminLogin = await request(app)
    .post("/admin/login")
    .send({ email: ADMIN_EMAIL, password: SEED_PASSWORD });
  const approve = await request(app)
    .post(`/admin/drivers/${pending.id}/approve`)
    .set(auth(adminLogin.body.token));
  assert.equal(approve.status, 200);
  assert.equal(approve.body.approval_status, "approved");

  const docs = await request(app).get("/drivers/me/documents").set(auth(pending.token));
  assert.equal(docs.body.approval_status, "approved");
  assert.equal(docs.body.documents.find((d) => d.document_slug === "drivers_license").status, "approved");

  assert.equal((await gate(pending.id)).body.approval_status, "approved");
});

test("admin reject sets the driver to rejected and keeps the gate closed", async () => {
  const pending = await registerAndLoginDriver(app, { approved: false });
  const adminLogin = await request(app)
    .post("/admin/login")
    .send({ email: ADMIN_EMAIL, password: SEED_PASSWORD });

  const reject = await request(app)
    .post(`/admin/drivers/${pending.id}/reject`)
    .set(auth(adminLogin.body.token));
  assert.equal(reject.status, 200);
  assert.equal(reject.body.approval_status, "rejected");
  assert.equal((await gate(pending.id)).body.approval_status, "rejected");
});

test("an unknown driver is 404 to Trips", async () => {
  assert.equal((await gate(999999)).status, 404);
});
