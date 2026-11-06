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

// Requesting, accepting, starting and completing a trip through these pages now goes through the
// Trips service; that whole browser journey is tested end to end through the gateway
// (tests/e2e). Here: the pages themselves, against a fake Trips.

test("the same process also answers the JSON API", async () => {
  // Was GET /vehicle-types, which moved to the Pricing service; any public JSON route proves the point.
  const res = await request(app).get("/drivers/1/ratings");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /application\/json/);
  assert.ok(Array.isArray(res.body));
});
