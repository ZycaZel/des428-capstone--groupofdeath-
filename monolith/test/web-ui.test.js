// The self-contained platform: the SAME Express process serves the EJS UI, the JSON API, and owns
// the one SQLite file. These tests drive the server-rendered pages over supertest, using cookie
// agents (the browser carries the JWT in the httpOnly ride_token cookie).
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");
const { SEED_PASSWORD } = require("../src/db/seed");

const app = freshApp();

const TRIP_FORM = {
  pickup_addr: "Terminal 21, Sukhumvit",
  pickup_lat: "13.7367",
  pickup_lng: "100.5626",
  dropoff_addr: "Silom Complex",
  dropoff_lat: "13.7278",
  dropoff_lng: "100.5341",
  vehicle_type: "economy",
};

function hasCookie(res, name) {
  const set = res.headers["set-cookie"] || [];
  return set.some((c) => c.startsWith(`${name}=`));
}

test("GET / serves the HTML request page", async () => {
  const res = await request(app).get("/");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/html/);
  assert.match(res.text, /Bangkok Ride/);
});

test("an unauthenticated page redirects to login", async () => {
  const res = await request(app).get("/my/trips");
  assert.equal(res.status, 303);
  assert.match(res.headers.location, /^\/login/);
});

test("POST /register sets the ride_token cookie and PRG-redirects; flash shows exactly once", async () => {
  const rider = request.agent(app);
  const email = `web-rider-${randomUUID()}@example.com`;

  const reg = await rider
    .post("/register")
    .type("form")
    .send({ name: "Web Rider", email, password: "WebPass123" });
  assert.equal(reg.status, 303);
  assert.equal(reg.headers.location, "/my/trips");
  assert.ok(hasCookie(reg, "ride_token"), "expected a ride_token cookie");

  // Cookie-authed page loads, and the one-shot flash is visible on the first view...
  const first = await rider.get("/my/trips");
  assert.equal(first.status, 200);
  assert.match(first.text, /Welcome to Bangkok Ride/);

  // ...and gone on the next view.
  const second = await rider.get("/my/trips");
  assert.equal(second.status, 200);
  assert.doesNotMatch(second.text, /Welcome to Bangkok Ride/);
});

test("POST /web/trips creates a trip and redirects to its detail page", async () => {
  const rider = request.agent(app);
  const email = `web-rider2-${randomUUID()}@example.com`;
  await rider.post("/register").type("form").send({ name: "R2", email, password: "WebPass123" });

  const created = await rider.post("/web/trips").type("form").send(TRIP_FORM);
  assert.equal(created.status, 303);
  assert.match(created.headers.location, /^\/my\/trips\/\d+$/);

  const detail = await rider.get(created.headers.location);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /requested/);
});

test("a seeded driver can accept, start and complete a trip through the UI", async () => {
  // Rider (browser) requests a trip.
  const rider = request.agent(app);
  const email = `web-rider3-${randomUUID()}@example.com`;
  await rider.post("/register").type("form").send({ name: "R3", email, password: "WebPass123" });
  const created = await rider.post("/web/trips").type("form").send(TRIP_FORM);
  const tripPath = created.headers.location; // /my/trips/:id
  const tripId = tripPath.split("/").pop();

  // Seeded driver (pre-approved) signs in via the UI and works the trip.
  const driver = request.agent(app);
  const login = await driver
    .post("/driver/login")
    .type("form")
    .send({ email: "kiat@example.com", password: SEED_PASSWORD });
  assert.equal(login.status, 303);
  assert.ok(hasCookie(login, "ride_token"));

  const accept = await driver.post(`/driver/trips/${tripId}/accept`).type("form").send({});
  assert.equal(accept.status, 303);
  const start = await driver.post(`/driver/trips/${tripId}/start`).type("form").send({});
  assert.equal(start.status, 303);
  const complete = await driver.post(`/driver/trips/${tripId}/complete`).type("form").send({});
  assert.equal(complete.status, 303);

  const detail = await driver.get(`/driver/trips/${tripId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /completed/);
});

test("the same process also answers the JSON API", async () => {
  // Was GET /vehicle-types, which moved to the Pricing service; any public JSON route proves the point.
  const res = await request(app).get("/drivers/1/ratings");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /application\/json/);
  assert.ok(Array.isArray(res.body));
});
