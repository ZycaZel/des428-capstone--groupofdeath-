"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { freshApp } = require("../test-helpers/app");

const app = freshApp();

test("GET /health is a liveness check that never touches the database", async () => {
  const res = await request(app).get("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "ok" });
});

test("GET /ready reports the database is reachable", async () => {
  const res = await request(app).get("/ready");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "ok" });
});

test("responses echo a request id header", async () => {
  const res = await request(app).get("/health");
  assert.ok(res.headers["x-request-id"], "expected X-Request-Id header");
});

test("unknown routes are a JSON 404", async () => {
  const res = await request(app).get("/definitely-not-a-route");
  assert.equal(res.status, 404);
  assert.ok(res.body.error);
});
