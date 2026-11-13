// End-to-end tests for the Trips service, against the RUNNING stack (Trips + monolith + Pricing):
//   docker compose run --rm trips-test
// Logins come from the monolith (it still owns accounts); trips go to the Trips service.
// These are the monolith's own trips / bidding / scheduled tests, ported: same requests, same
// expected answers, plus checks that the money landed in the monolith.
"use strict";

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const request = require("supertest");

const trips = request(process.env.TRIPS_URL || "http://localhost:3001");
const mono = request(process.env.MONOLITH_URL || "http://localhost:8080");

// Area B: Trips' own /internal API wants the MONOLITH's service token (the only allowed caller).
let monolithToken;
function monolithAuthHeader() {
  if (monolithToken === undefined) {
    const fetchToken =
      'const b=new URLSearchParams({grant_type:"client_credentials",client_id:"monolith",client_secret:process.env.MONOLITH_CLIENT_SECRET||""});' +
      'fetch(process.env.KEYCLOAK_TOKEN_URL,{method:"POST",body:b}).then(r=>r.json()).then(j=>process.stdout.write(j.access_token||""))';
    monolithToken = require("node:child_process").execFileSync(process.execPath, ["-e", fetchToken]).toString().trim();
    if (monolithToken.length === 0) throw new Error("could not get a monolith service token");
  }
  return { Authorization: `Bearer ${monolithToken}` };
}

// Area B: the monolith's /internal API wants a trips-service token, like the real Trips service sends.
const { execFileSync } = require("node:child_process");
let internalToken;
function internalAuthHeader() {
  if (internalToken === undefined) {
    const fetchToken =
      'const b=new URLSearchParams({grant_type:"client_credentials",client_id:"trips-service",client_secret:process.env.TRIPS_CLIENT_SECRET||""});' +
      'fetch(process.env.KEYCLOAK_TOKEN_URL,{method:"POST",body:b}).then(r=>r.json()).then(j=>process.stdout.write(j.access_token||""))';
    internalToken = execFileSync(process.execPath, ["-e", fetchToken]).toString().trim();
    if (internalToken.length === 0) throw new Error("could not get a trips-service token");
  }
  return { Authorization: `Bearer ${internalToken}` };
}

const PASSWORD = "RideHail-2026!";
const PICKUP = { pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626 };
const DROPOFF = { dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341 };
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const future = (ms) => new Date(Date.now() + ms).toISOString();

async function rider(name = "Rider") {
  const email = `r-${randomUUID()}@example.com`;
  const reg = await mono.post("/riders").send({ email, password: "TestPass123", name });
  assert.equal(reg.status, 201);
  const login = await mono.post("/riders/login").send({ email, password: "TestPass123" });
  return { id: reg.body.id, token: login.body.token };
}

let adminToken;
async function driver(name = "Driver", { approved = true } = {}) {
  const email = `d-${randomUUID()}@example.com`;
  const reg = await mono.post("/drivers").send({
    email, password: "TestPass123", name, vehicle_plate: "1AB-2345", vehicle_model: "Toyota Vios",
  });
  assert.equal(reg.status, 201);
  if (approved) {
    const ok = await mono.post(`/admin/drivers/${reg.body.id}/approve`).set(auth(adminToken));
    assert.equal(ok.status, 200);
  }
  const login = await mono.post("/drivers/login").send({ email, password: "TestPass123" });
  return { id: reg.body.id, token: login.body.token };
}

before(async () => {
  // Tests do not depend on an empty database (every test registers fresh riders and drivers),
  // so a reset is optional: it only works when Trips runs with ENABLE_TEST_RESET=true.
  await trips.post("/internal/test/reset").set(monolithAuthHeader());
  const admin = await mono.post("/admin/login").send({ email: "admin@example.com", password: PASSWORD });
  adminToken = admin.body.token;
});

test("trip lifecycle (ported from the monolith's test/trips.test.js)", async (t) => {
  let riderA, riderB, driverA, driverB, tripT1, tripT3, tripT4;

  await t.test("setup", async () => {
    riderA = await rider("Rider A");
    riderB = await rider("Rider B");
    driverA = await driver("Driver A");
    driverB = await driver("Driver B");
  });

  await t.test("GET /trips requires auth", async () => {
    assert.equal((await trips.get("/trips")).status, 401);
    assert.equal((await trips.get("/trips").set("Authorization", "Bearer garbage")).status, 401);
  });

  await t.test("requesting a trip: 201, Location header, ids start at 7001", async () => {
    // 7001 exactly on a brand-new database; ids are never reused afterwards (other services hold them).
    const res = await trips.post("/trips").set(auth(riderA.token)).send({ ...PICKUP, ...DROPOFF });
    assert.equal(res.status, 201);
    assert.ok(res.body.id >= 7001);
    assert.equal(res.headers.location, `/trips/${res.body.id}`);
    assert.equal(res.body.status, "requested");
    tripT1 = res.body;
  });

  await t.test("validation: missing dropoff -> 400 with details; malformed JSON -> 400", async () => {
    const res = await trips.post("/trips").set(auth(riderA.token)).send({ ...PICKUP });
    assert.equal(res.status, 400);
    assert.ok(Array.isArray(res.body.details));
    const bad = await trips.post("/trips").set(auth(riderA.token)).set("Content-Type", "application/json").send('{"pickup_addr": "oops"');
    assert.equal(bad.status, 400);
  });

  await t.test("unknown vehicle class -> 400 (Pricing says so)", async () => {
    const res = await trips.post("/trips").set(auth(riderA.token)).send({ ...PICKUP, ...DROPOFF, vehicle_type: "spaceship" });
    assert.equal(res.status, 400);
  });

  await t.test("idempotent request: same Idempotency-Key returns the same trip, no duplicate", async () => {
    const body = { ...PICKUP, ...DROPOFF, pickup_addr: "Idempotent Pickup" };
    const first = await trips.post("/trips").set(auth(riderA.token)).set("Idempotency-Key", "req-1").send(body);
    const replay = await trips.post("/trips").set(auth(riderA.token)).set("Idempotency-Key", "req-1").send(body);
    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id, first.body.id);
    const list = await trips.get("/trips?size=50").set(auth(riderA.token));
    assert.equal(list.headers["x-total-count"], "2");
  });

  await t.test("driver accept is a lost-update race: exactly one 200, one 409", async () => {
    tripT3 = (await trips.post("/trips").set(auth(riderA.token)).send({ ...PICKUP, ...DROPOFF, pickup_addr: "Race" })).body;
    const [a, b] = await Promise.all([
      trips.post(`/trips/${tripT3.id}/accept`).set(auth(driverA.token)),
      trips.post(`/trips/${tripT3.id}/accept`).set(auth(driverB.token)),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    const winner = a.status === 200 ? a.body : b.body;
    const check = await trips.get(`/trips/${tripT3.id}`).set(auth(riderA.token));
    assert.equal(check.body.status, "matched");
    assert.equal(check.body.driver_id, winner.driver_id);
  });

  await t.test("idempotent accept replays; a second driver still gets 409", async () => {
    const trip = (await trips.post("/trips").set(auth(riderA.token)).send({ ...PICKUP, ...DROPOFF })).body;
    const first = await trips.post(`/trips/${trip.id}/accept`).set(auth(driverA.token)).set("Idempotency-Key", "acc-1");
    const replay = await trips.post(`/trips/${trip.id}/accept`).set(auth(driverA.token)).set("Idempotency-Key", "acc-1");
    assert.equal(first.status, 200);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.matched_at, first.body.matched_at);
    assert.equal((await trips.post(`/trips/${trip.id}/accept`).set(auth(driverB.token))).status, 409);
    tripT4 = first.body;
  });

  await t.test("start -> complete: fare charged in the monolith, driver credited, event recorded", async () => {
    assert.equal((await trips.post(`/trips/${tripT4.id}/start`).set(auth(driverB.token))).status, 403);
    assert.equal((await trips.post(`/trips/${tripT4.id}/complete`).set(auth(driverA.token))).status, 409);
    const started = await trips.post(`/trips/${tripT4.id}/start`).set(auth(driverA.token));
    assert.equal(started.status, 200);
    assert.equal(started.body.status, "enroute");
    assert.equal((await trips.post(`/trips/${tripT4.id}/start`).set(auth(driverA.token))).status, 409);

    const before = await mono.get("/drivers/me/earnings").set(auth(driverA.token));
    const completed = await trips.post(`/trips/${tripT4.id}/complete`).set(auth(driverA.token));
    assert.equal(completed.status, 200);
    assert.equal(completed.body.trip.status, "completed");
    assert.ok(completed.body.trip.fare_cents > 0);
    assert.equal(completed.body.payment.status, "charged");
    assert.equal(completed.body.payment.amount_cents, completed.body.trip.fare_cents);
    const earning = Math.round(completed.body.trip.fare_cents * 0.8);
    assert.equal(completed.body.driver_earning_cents, earning);

    // the money landed in the monolith
    const after = await mono.get("/drivers/me/earnings").set(auth(driverA.token));
    assert.equal(after.body.balance_cents - before.body.balance_cents, earning);
    const pay = await mono.get(`/payments/${completed.body.payment.id}`).set(auth(riderA.token));
    assert.equal(pay.status, 200);

    // the lifecycle log lives in the Trips database now
    const events = await trips.get(`/internal/trips/${tripT4.id}/events`).set(monolithAuthHeader());
    const done = events.body.find((e) => e.type === "trip.completed");
    assert.ok(done, "expected a trip.completed event");
    assert.equal(JSON.parse(done.payload_json).fare_cents, completed.body.trip.fare_cents);
    tripT4 = completed.body.trip;
  });

  await t.test("cancel: a requested trip with no charge -> cancelled, nothing refunded", async () => {
    const trip = (await trips.post("/trips").set(auth(riderA.token)).send({ ...PICKUP, ...DROPOFF })).body;
    const res = await trips.post(`/trips/${trip.id}/cancel`).set(auth(riderA.token));
    assert.equal(res.status, 200);
    assert.equal(res.body.trip.status, "cancelled");
    assert.equal(res.body.refunded_payment, null);
  });

  await t.test("cancel: a matched trip that was already charged is refunded to the rider's wallet", async () => {
    const trip = (await trips.post("/trips").set(auth(riderA.token)).send({ ...PICKUP, ...DROPOFF })).body;
    assert.equal((await trips.post(`/trips/${trip.id}/accept`).set(auth(driverA.token))).status, 200);
    // Same trick as the monolith's test: put a charge on the trip before it completes.
    const charge = await mono.post("/internal/settlements").set(internalAuthHeader()).send({ trip_id: trip.id, rider_id: riderA.id, driver_id: driverA.id, fare_cents: 4321 });
    assert.equal(charge.status, 201);
    const walletBefore = await mono.get("/wallet").set(auth(riderA.token));

    const res = await trips.post(`/trips/${trip.id}/cancel`).set(auth(riderA.token));
    assert.equal(res.status, 200);
    assert.equal(res.body.trip.status, "cancelled");
    assert.equal(res.body.refunded_payment.id, charge.body.payment.id);
    assert.equal(res.body.refunded_payment.status, "refunded");
    const walletAfter = await mono.get("/wallet").set(auth(riderA.token));
    assert.equal(walletAfter.body.balance_cents - walletBefore.body.balance_cents, 4321);
  });

  await t.test("cancel is illegal once a trip is completed -> 409", async () => {
    assert.equal((await trips.post(`/trips/${tripT4.id}/cancel`).set(auth(riderA.token))).status, 409);
  });

  await t.test("GET /trips is paginated with X-Total-Count / X-Page", async () => {
    const page1 = await trips.get("/trips?page=1&size=2").set(auth(riderA.token));
    assert.equal(page1.status, 200);
    assert.equal(page1.body.length, 2);
    assert.equal(page1.headers["x-total-count"], "6");
    assert.equal(page1.headers["x-page"], "1");
  });

  await t.test("GET /trips/:id is participant-only", async () => {
    assert.equal((await trips.get(`/trips/${tripT1.id}`).set(auth(riderB.token))).status, 403);
    assert.equal((await trips.get(`/trips/${tripT1.id}`).set(auth(driverB.token))).status, 403);
    assert.equal((await trips.get(`/trips/${tripT1.id}`).set(auth(riderA.token))).status, 200);
    assert.equal((await trips.get("/trips/999999").set(auth(riderA.token))).status, 404);
  });
});

// ---- ported from test/bidding.test.js ----

async function biddingTrip(r, maxFareCents = 20000) {
  const res = await trips.post("/trips").set(auth(r.token)).send({ ...PICKUP, ...DROPOFF, ride_type: "bidding", max_fare_cents: maxFareCents });
  assert.equal(res.status, 201);
  assert.equal(res.body.status, "bidding");
  assert.equal(res.body.fare_cents, null);
  return res.body;
}

test("two concurrent accepts of different bids yield exactly one winner", async () => {
  const r = await rider();
  const d1 = await driver("D1");
  const d2 = await driver("D2");
  const trip = await biddingTrip(r);
  const b1 = await trips.post(`/trips/${trip.id}/bids`).set(auth(d1.token)).send({ amount_cents: 15000 });
  const b2 = await trips.post(`/trips/${trip.id}/bids`).set(auth(d2.token)).send({ amount_cents: 12000 });
  assert.equal(b1.status, 201);
  assert.equal(b2.status, 201);
  const [a, b] = await Promise.all([
    trips.post(`/trips/${trip.id}/bids/${b1.body.id}/accept`).set(auth(r.token)),
    trips.post(`/trips/${trip.id}/bids/${b2.body.id}/accept`).set(auth(r.token)),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const check = await trips.get(`/trips/${trip.id}`).set(auth(r.token));
  assert.equal(check.body.status, "matched");
  const bids = await trips.get(`/trips/${trip.id}/bids`).set(auth(r.token));
  const accepted = bids.body.filter((x) => x.status === "accepted");
  assert.equal(accepted.length, 1);
  assert.equal(bids.body.filter((x) => x.status === "rejected").length, 1);
  assert.equal(check.body.fare_cents, accepted[0].amount_cents);
  assert.equal(check.body.driver_id, accepted[0].driver_id);
});

test("accept-vs-withdraw on one bid: exactly one side wins", async () => {
  const r = await rider();
  const d = await driver();
  const trip = await biddingTrip(r);
  const bid = await trips.post(`/trips/${trip.id}/bids`).set(auth(d.token)).send({ amount_cents: 10000 });
  const [acc, wd] = await Promise.all([
    trips.post(`/trips/${trip.id}/bids/${bid.body.id}/accept`).set(auth(r.token)),
    trips.post(`/trips/${trip.id}/bids/${bid.body.id}/withdraw`).set(auth(d.token)),
  ]);
  assert.deepEqual([acc.status, wd.status].sort(), [200, 409]);
});

test("bids: duplicate 409, over max fare 400, unapproved driver 403", async () => {
  const r = await rider();
  const d = await driver();
  const trip = await biddingTrip(r, 10000);
  assert.equal((await trips.post(`/trips/${trip.id}/bids`).set(auth(d.token)).send({ amount_cents: 9000 })).status, 201);
  assert.equal((await trips.post(`/trips/${trip.id}/bids`).set(auth(d.token)).send({ amount_cents: 8000 })).status, 409);
  const d2 = await driver();
  assert.equal((await trips.post(`/trips/${trip.id}/bids`).set(auth(d2.token)).send({ amount_cents: 10001 })).status, 400);
  const pending = await driver("Pending", { approved: false });
  assert.equal((await trips.post(`/trips/${trip.id}/bids`).set(auth(pending.token)).send({ amount_cents: 9000 })).status, 403);
});

test("an unapproved driver is 403 on accept", async () => {
  const r = await rider();
  const pending = await driver("Pending", { approved: false });
  const trip = (await trips.post("/trips").set(auth(r.token)).send({ ...PICKUP, ...DROPOFF })).body;
  assert.equal((await trips.post(`/trips/${trip.id}/accept`).set(auth(pending.token))).status, 403);
});

test("a completed bidding trip charges the winning bid", async () => {
  const r = await rider();
  const d = await driver();
  const trip = await biddingTrip(r);
  const bid = await trips.post(`/trips/${trip.id}/bids`).set(auth(d.token)).send({ amount_cents: 11111 });
  assert.equal((await trips.post(`/trips/${trip.id}/bids/${bid.body.id}/accept`).set(auth(r.token))).status, 200);
  await trips.post(`/trips/${trip.id}/start`).set(auth(d.token));
  const done = await trips.post(`/trips/${trip.id}/complete`).set(auth(d.token));
  assert.equal(done.status, 200);
  assert.equal(done.body.payment.amount_cents, 11111);
});

// ---- ported from test/scheduled.test.js ----

test("scheduled rides: wait, manual dispatch, sweeper, past time rejected", async () => {
  const r = await rider();
  const d = await driver();

  const s1 = await trips.post("/trips").set(auth(r.token)).send({ ...PICKUP, ...DROPOFF, scheduled_at: future(3600_000) });
  assert.equal(s1.status, 201);
  assert.equal(s1.body.status, "scheduled");
  assert.equal((await trips.post(`/trips/${s1.body.id}/accept`).set(auth(d.token))).status, 409);

  const dispatched = await trips.post(`/trips/${s1.body.id}/dispatch`).set(auth(r.token));
  assert.equal(dispatched.status, 200);
  assert.equal(dispatched.body.status, "requested");
  assert.equal((await trips.post(`/trips/${s1.body.id}/dispatch`).set(auth(r.token))).status, 409);
  assert.equal((await trips.post(`/trips/${s1.body.id}/accept`).set(auth(d.token))).status, 200);

  const s2 = await trips.post("/trips").set(auth(r.token)).send({ ...PICKUP, ...DROPOFF, scheduled_at: future(3600_000) });
  assert.equal((await trips.post("/internal/scheduler/run").set(monolithAuthHeader()).send({ now: new Date().toISOString() })).body.dispatched, 0);
  const swept = await trips.post("/internal/scheduler/run").set(monolithAuthHeader()).send({ now: future(2 * 3600_000) });
  assert.ok(swept.body.dispatched >= 1);
  assert.equal((await trips.get(`/trips/${s2.body.id}`).set(auth(r.token))).body.status, "requested");

  const past = await trips.post("/trips").set(auth(r.token)).send({ ...PICKUP, ...DROPOFF, scheduled_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal(past.status, 400);
});

// ---- the boundary itself ----

test("responses carry the X-Request-Id they were given", async () => {
  const r = await rider();
  const res = await trips.get("/trips").set(auth(r.token)).set("X-Request-Id", "trace-trips-1");
  assert.equal(res.headers["x-request-id"], "trace-trips-1");
});

// ---- Area B: the monolith's /internal API checks service tokens itself (network is not identity) ----
const { test: areaBTest } = require("node:test");
const areaBAssert = require("node:assert/strict");

areaBTest("Area B: monolith /internal refuses anything but a valid trips-service token", async () => {
  const path = "/internal/drivers/1";
  areaBAssert.equal((await mono.get(path)).status, 401, "no token");
  const good = internalAuthHeader().Authorization;
  const forged = good.slice(0, -6) + (good.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA");
  areaBAssert.equal((await mono.get(path).set("Authorization", forged)).status, 401, "forged signature");
  const email = `areab-${Date.now()}@test.local`;
  await mono.post("/riders").send({ email, password: "RideHail-2026x", name: "Area B" });
  const login = await mono.post("/riders/login").send({ email, password: "RideHail-2026x" });
  areaBAssert.equal(typeof login.body.token, "string", "rider login");
  areaBAssert.equal((await mono.get(path).set("Authorization", `Bearer ${login.body.token}`)).status, 401, "a rider's own token");
  const res = await mono.get(path).set("Authorization", good);
  areaBAssert.ok([200, 404].includes(res.status), `trips-service token got ${res.status}`);
});

areaBTest("Area B: Trips /internal accepts only the monolith's service token", async () => {
  const path = "/internal/cancellation-reasons";
  areaBAssert.equal((await trips.get(path)).status, 401, "no token");
  const good = monolithAuthHeader().Authorization;
  const forged = good.slice(0, -6) + (good.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA");
  areaBAssert.equal((await trips.get(path).set("Authorization", forged)).status, 401, "forged signature");
  const email = `areab-t-${Date.now()}@test.local`;
  await mono.post("/riders").send({ email, password: "RideHail-2026x", name: "Area B" });
  const login = await mono.post("/riders/login").send({ email, password: "RideHail-2026x" });
  areaBAssert.equal((await trips.get(path).set("Authorization", `Bearer ${login.body.token}`)).status, 403, "a rider's own token");
  areaBAssert.equal((await trips.get(path).set("Authorization", good)).status, 200, "monolith service token");
});

// ---- Area D: a settlement repeated with the same Idempotency-Key is saved once ----
const { test: areaDTest } = require("node:test");
const areaDAssert = require("node:assert/strict");

areaDTest("Area D: a settlement repeated with the same Idempotency-Key is saved once", async () => {
  const tripId = 900000 + Math.floor(Math.random() * 90000);
  const body = { trip_id: tripId, rider_id: 1, driver_id: 1, fare_cents: 1234 };
  const key = `settlement:${tripId}`;
  const first = await mono.post("/internal/settlements").set(internalAuthHeader()).set("Idempotency-Key", key).send(body);
  const again = await mono.post("/internal/settlements").set(internalAuthHeader()).set("Idempotency-Key", key).send(body);
  areaDAssert.equal(first.status, 201, JSON.stringify(first.body));
  areaDAssert.equal(again.status, 201, "the repeat replays the first answer, status included");
  areaDAssert.equal(again.headers["idempotent-replayed"], "true");
  areaDAssert.deepEqual(again.body, first.body, "same payment, not a second one");
});

// ---- Area D step 2: the three fault switches on the settlement call, each survived ----
// These call the REAL Trips client (src/clients/monolith.js) against the REAL monolith.
const { test: faultTest } = require("node:test");
const faultAssert = require("node:assert/strict");
const tripsToMonolith = require("../src/clients/monolith");
const setFault = (body) => mono.post("/internal/faults").set(internalAuthHeader()).send(body);
const clearFaults = () => mono.delete("/internal/faults").set(internalAuthHeader());
const faultsNow = async () => (await mono.get("/internal/faults").set(internalAuthHeader())).body;
const newTripId = () => 800000 + Math.floor(Math.random() * 90000);
const settle = (tripId) => tripsToMonolith.settleTrip({ tripId, riderId: 1, driverId: 1, fareCents: 1500 }, `fault-${tripId}`);

faultTest("Area D fault 1: reply lost after the write -> retried with the same key, saved once", async () => {
  const tripId = newTripId();
  await clearFaults();
  try {
    faultAssert.equal((await setFault({ mode: "lost-reply", count: 1 })).status, 200);
    const r = await settle(tripId);
    faultAssert.ok(r && r.payment, "Trips got the settlement back");
    const f = await faultsNow();
    faultAssert.equal(f.triggered, 1, "the fault fired");
    faultAssert.equal(f.writes[String(tripId)], 1, "saved exactly once");
  } finally { await clearFaults(); }
});

faultTest("Area D fault 2: reply slower than the timeout -> retried with the same key, saved once", async () => {
  const tripId = newTripId();
  await clearFaults();
  try {
    await setFault({ mode: "slow-reply", count: 1, delay_ms: 2600 });
    const started = Date.now();
    const r = await settle(tripId);
    faultAssert.ok(r && r.payment);
    faultAssert.ok(Date.now() - started >= 2000, "the first attempt waited for the 2 s timeout");
    const f = await faultsNow();
    faultAssert.equal(f.triggered, 1);
    faultAssert.equal(f.writes[String(tripId)], 1, "saved exactly once");
  } finally { await clearFaults(); }
});

faultTest("Area D fault 3: settlements down for a window -> refused without saving, then saved once after", async () => {
  const tripId = newTripId();
  await clearFaults();
  try {
    await setFault({ mode: "down", seconds: 3 });
    await faultAssert.rejects(settle(tripId), /unavailable/, "in-call retries cannot outlast a 3 s outage");
    faultAssert.equal((await faultsNow()).writes[String(tripId)], undefined, "nothing saved while down");
    await new Promise((r) => setTimeout(r, 3200));
    const r = await settle(tripId);
    faultAssert.ok(r && r.payment, "the next attempt (in the app: the saga sweep) succeeds");
    faultAssert.equal((await faultsNow()).writes[String(tripId)], 1, "saved exactly once");
  } finally { await clearFaults(); }
});

// ---- Area D: the bid-place vs bid-accept race ----
// The README names the bid-accept race and guards accept-vs-withdraw. Placing a bid was not guarded:
// placeBid checked "status = bidding" and inserted in two separate steps, so a bid accepted in
// between left the new bid 'pending' on a matched trip. The hook widens that gap to 300 ms so the
// two requests reliably meet inside it.
const { test: raceTest } = require("node:test");
const raceAssert = require("node:assert/strict");
const setBidRaceWindow = (ms) => trips.post("/internal/faults/bid-race-window").set(monolithAuthHeader()).send({ ms });

raceTest("Area D race: a bid placed while another bid is accepted never stays pending on a matched trip", async () => {
  const r = await rider("Race Rider");
  const a = await driver("Race A");
  const b = await driver("Race B");
  const trip = await biddingTrip(r);
  const bidA = await trips.post(`/trips/${trip.id}/bids`).set(auth(a.token)).send({ amount_cents: 15000 });
  raceAssert.equal(bidA.status, 201);
  raceAssert.equal((await setBidRaceWindow(300)).status, 200, "race-window hook available");
  try {
    const [placed, accepted] = await Promise.all([
      trips.post(`/trips/${trip.id}/bids`).set(auth(b.token)).send({ amount_cents: 14000 }),
      new Promise((ok) => setTimeout(ok, 100)).then(() =>
        trips.post(`/trips/${trip.id}/bids/${bidA.body.id}/accept`).set(auth(r.token))),
    ]);
    raceAssert.equal(accepted.status, 200, "the rider accepted bid A");
    const bids = (await trips.get(`/trips/${trip.id}/bids`).set(auth(r.token))).body;
    const pending = bids.filter((x) => x.status === "pending");
    raceAssert.deepEqual(pending, [], `no bid may stay pending on a matched trip (B's bid answered ${placed.status})`);
  } finally {
    await setBidRaceWindow(0);
  }
});
// ---- Area B: BOLA in the inherited public ratings endpoints ----
// GET /drivers/:id/ratings and /riders/:id/ratings need no login and returned every review with its
// trip_id, rider_id and driver_id and an exact timestamp: anyone could walk the ids and rebuild who
// rode with whom, and when. The reputation is meant to be public; the trips and people behind it are not.
const { test: bolaTest } = require("node:test");
const bolaAssert = require("node:assert/strict");

bolaTest("Area B BOLA: a driver's public ratings do not reveal trips or riders to strangers", async () => {
  const r = await rider("Bola Rider");
  const d = await driver("Bola Driver");
  const stranger = await rider("Stranger");
  const trip = await biddingTrip(r);
  const bid = await trips.post(`/trips/${trip.id}/bids`).set(auth(d.token)).send({ amount_cents: 11000 });
  bolaAssert.equal((await trips.post(`/trips/${trip.id}/bids/${bid.body.id}/accept`).set(auth(r.token))).status, 200);
  bolaAssert.equal((await trips.post(`/trips/${trip.id}/start`).set(auth(d.token))).status, 200);
  bolaAssert.equal((await trips.post(`/trips/${trip.id}/complete`).set(auth(d.token))).status, 200);
  bolaAssert.equal((await mono.post(`/trips/${trip.id}/rating`).set(auth(r.token)).send({ stars: 4, comment: "fine" })).status, 200);

  const path = `/drivers/${d.id}/ratings`;
  const anonymous = await mono.get(path);
  const other = await mono.get(path).set(auth(stranger.token));
  const own = await mono.get(path).set(auth(d.token));
  for (const [who, res] of [["anonymous", anonymous], ["another rider", other]]) {
    bolaAssert.equal(res.status, 200, `${who}: the reputation stays public`);
    bolaAssert.equal(res.body.length, 1);
    bolaAssert.equal(res.body[0].stars, 4);
    for (const field of ["trip_id", "rider_id", "driver_id", "created_at"]) {
      bolaAssert.equal(field in res.body[0], false, `${who} must not see ${field}`);
    }
  }
  bolaAssert.equal(own.body[0].trip_id, trip.id, "the driver still sees his own trips");
});
