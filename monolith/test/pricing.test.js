"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");

const app = freshApp();

test("GET /pricing/quote returns a positive fare for a normal Sukhumvit trip", async () => {
  const res = await request(app).get("/pricing/quote").query({
    pickup_lat: 13.7367,
    pickup_lng: 100.5626,
    dropoff_lat: 13.73,
    dropoff_lng: 100.57,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body.fare_cents > 0);
  assert.ok(res.body.distance_km > 0);
  assert.equal(res.body.surge_multiplier, 1.0);
});

test("GET /pricing/quote applies airport surge for a Suvarnabhumi pickup", async () => {
  const res = await request(app).get("/pricing/quote").query({
    pickup_lat: 13.69,
    pickup_lng: 100.75,
    dropoff_lat: 13.73,
    dropoff_lng: 100.56,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.surge_multiplier, 1.8);
});

test("GET /pricing/quote validates coordinates: missing/out-of-range -> 400", async () => {
  const missing = await request(app).get("/pricing/quote").query({ pickup_lat: 13.7 });
  assert.equal(missing.status, 400);

  const outOfRange = await request(app).get("/pricing/quote").query({
    pickup_lat: 999,
    pickup_lng: 100.5,
    dropoff_lat: 13.7,
    dropoff_lng: 100.5,
  });
  assert.equal(outOfRange.status, 400);
});
