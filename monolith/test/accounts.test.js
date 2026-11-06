"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { registerAndLoginRider, registerAndLoginDriver } = require("../test-helpers/auth");

const app = freshApp();

test("rider registration returns 201, a Location header, and never leaks the password hash", async () => {
  const res = await request(app)
    .post("/riders")
    .send({ email: "jane@example.com", password: "SuperSecret1", name: "Jane Rider" });

  assert.equal(res.status, 201);
  assert.equal(res.headers.location, `/riders/${res.body.id}`);
  assert.equal(res.body.email, "jane@example.com");
  assert.equal(res.body.password_hash, undefined);
});

test("rider registration rejects a duplicate email with 409", async () => {
  await request(app)
    .post("/riders")
    .send({ email: "dup@example.com", password: "SuperSecret1", name: "First" });
  const res = await request(app)
    .post("/riders")
    .send({ email: "dup@example.com", password: "SuperSecret1", name: "Second" });
  assert.equal(res.status, 409);
});

test("rider registration validation: missing fields -> 400 with details", async () => {
  const res = await request(app).post("/riders").send({ email: "not-an-email" });
  assert.equal(res.status, 400);
  assert.ok(Array.isArray(res.body.details));
  assert.ok(res.body.details.length > 0);
});

test("rider login succeeds with correct credentials and fails with wrong password", async () => {
  await request(app)
    .post("/riders")
    .send({ email: "login-rider@example.com", password: "CorrectHorse1", name: "Login Rider" });

  const ok = await request(app)
    .post("/riders/login")
    .send({ email: "login-rider@example.com", password: "CorrectHorse1" });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);

  const bad = await request(app)
    .post("/riders/login")
    .send({ email: "login-rider@example.com", password: "WrongPassword" });
  assert.equal(bad.status, 401);
});

test("GET /riders/me requires auth: 401 with no header, 401 with a garbage token, 200 with a real one", async () => {
  const noAuth = await request(app).get("/riders/me");
  assert.equal(noAuth.status, 401);

  const badAuth = await request(app).get("/riders/me").set("Authorization", "Bearer not-a-jwt");
  assert.equal(badAuth.status, 401);

  const rider = await registerAndLoginRider(app);
  const good = await request(app).get("/riders/me").set("Authorization", `Bearer ${rider.token}`);
  assert.equal(good.status, 200);
  assert.equal(good.body.id, rider.id);
});

test("a driver token cannot access a rider-only route", async () => {
  const driver = await registerAndLoginDriver(app);
  const res = await request(app).get("/riders/me").set("Authorization", `Bearer ${driver.token}`);
  assert.equal(res.status, 401);
});

test("rider saved addresses: create then list", async () => {
  const rider = await registerAndLoginRider(app);

  const created = await request(app)
    .post("/riders/me/addresses")
    .set("Authorization", `Bearer ${rider.token}`)
    .send({ label: "Home", address: "1 Test St", lat: 13.75, lng: 100.5 });
  assert.equal(created.status, 201);
  assert.equal(created.body.label, "Home");

  const list = await request(app)
    .get("/riders/me/addresses")
    .set("Authorization", `Bearer ${rider.token}`);
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
});

test("driver registration + login mirrors the rider flow", async () => {
  const registered = await request(app).post("/drivers").send({
    email: "driver-flow@example.com",
    password: "DriverPass1",
    name: "Flow Driver",
    vehicle_plate: "9XY-4321",
    vehicle_model: "Honda City",
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.status, "offline");

  const login = await request(app)
    .post("/drivers/login")
    .send({ email: "driver-flow@example.com", password: "DriverPass1" });
  assert.equal(login.status, 200);
  assert.ok(login.body.token);

  const me = await request(app)
    .get("/drivers/me")
    .set("Authorization", `Bearer ${login.body.token}`);
  assert.equal(me.status, 200);
  assert.equal(me.body.email, "driver-flow@example.com");
});

test("driver can go online/offline and update location", async () => {
  const driver = await registerAndLoginDriver(app);

  const status = await request(app)
    .patch("/drivers/me/status")
    .set("Authorization", `Bearer ${driver.token}`)
    .send({ status: "online" });
  assert.equal(status.status, 200);
  assert.equal(status.body.status, "online");

  const badStatus = await request(app)
    .patch("/drivers/me/status")
    .set("Authorization", `Bearer ${driver.token}`)
    .send({ status: "on-a-break" });
  assert.equal(badStatus.status, 400);

  const location = await request(app)
    .patch("/drivers/me/location")
    .set("Authorization", `Bearer ${driver.token}`)
    .send({ lat: 13.75, lng: 100.5 });
  assert.equal(location.status, 200);
  assert.equal(location.body.lat, 13.75);
  assert.equal(location.body.lng, 100.5);
});
