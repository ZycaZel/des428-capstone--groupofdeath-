"use strict";

// Idempotency keys are scoped to a ROLE-QUALIFIED actor ("rider:5", "driver:5", ...), so one
// principal cannot replay another's stored response by reusing the same Idempotency-Key, and the
// separate rider/driver id spaces never collide. Unit-level test against withIdempotency directly.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { freshApp } = require("../test-helpers/app");
const { withIdempotency } = require("../src/db/idempotency");

freshApp(); // bootstrap the in-memory DB (creates idempotency_keys)

test("idempotency keys are scoped per role-qualified actor", () => {
  const a = withIdempotency("shared", "POST /trips", () => ({ statusCode: 201, body: { who: "rider-5" } }), "rider:5");
  assert.equal(a.statusCode, 201);
  assert.deepEqual(a.body, { who: "rider-5" });
  assert.equal(a.replayed, false);

  // driver:5 reuses the SAME literal key on a different endpoint -> its OWN write, not a false
  // cross-role conflict: the role prefix keeps rider 5 and driver 5 in separate key spaces.
  const b = withIdempotency("shared", "POST /trips/1/accept", () => ({ statusCode: 200, body: { who: "driver-5" } }), "driver:5");
  assert.equal(b.statusCode, 200);
  assert.deepEqual(b.body, { who: "driver-5" });
  assert.equal(b.replayed, false);

  // rider:5 replaying its key gets its own original body (not a re-run, not driver 5's)
  const a2 = withIdempotency("shared", "POST /trips", () => ({ statusCode: 500, body: { who: "reran" } }), "rider:5");
  assert.equal(a2.statusCode, 201);
  assert.deepEqual(a2.body, { who: "rider-5" });
  assert.equal(a2.replayed, true);
});

test("same actor + same key on a different endpoint conflicts", () => {
  withIdempotency("dual", "POST /a", () => ({ statusCode: 200, body: { ok: true } }), "rider:9");
  assert.throws(
    () => withIdempotency("dual", "POST /b", () => ({ statusCode: 200, body: {} }), "rider:9"),
    /already been used for a different request/
  );
});
