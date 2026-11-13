// Area E, Stage A (Pact consumer test): monolith -> Trips, GET /internal/trips/:id.
//
// Calls the REAL client function (clients/trips.js: findTrip), not a hand-written fetch, against
// Pact's mock server standing in for Trips. The contract lists ONLY the fields the monolith's
// code actually reads off a trip - checked by grepping every access, not assumed:
//   modules/payments/service.js:getPayment        reads trip.driver_id
//   modules/ratings/service.js:rateTrip            reads trip.rider_id, trip.status, trip.driver_id
//   modules/ratings/service.js:rateTripByDriver     reads trip.driver_id, trip.status, trip.rider_id
// No other field of the response is asserted, so this contract can never silently drift from
// what the monolith truly depends on.
//
// The scenario is "a trip in status requested exists" - driver_id null, status "requested" - not
// a completed trip with a driver, because that's what a trip actually looks like the moment it's
// created (services/trips/src/db.js's schema: driver_id is nullable, status defaults to
// 'requested'), and the monolith's own code already handles that null safely (payments/service.js
// and ratings/service.js both only ever compare driver_id with ===/!==, never call a method on
// it - confirmed by reading every access site, not assumed). "7001" below is only ever a
// PLACEHOLDER example for this mock: Trips never seeds an actual trip 7001 row (its own
// migrateAndSeed() only resets the id SEQUENCE so the next real trip created becomes 7001 - see
// services/trips/src/db.js's primeTripIds()). Stage B's provider verification substitutes the
// real id of a trip it creates through Trips' own API for this placeholder (fromProviderState
// below); this mock, which never talks to the real Trips, keeps using the placeholder as-is.
//
// findTrip() mints a real Keycloak service token before every call (clients/serviceToken.js).
// A consumer test has no Keycloak to call, and shouldn't need one - Pact matches the
// Authorization header by PATTERN below, never by its actual value, so the token's real value is
// not this layer's concern. This test stubs ONLY the token source with a fixed fake string, via
// Node's require cache, installed BEFORE clients/trips.js (which requires it) is ever required.
// The real findTrip(), the real call(), the real config module all run unmodified - only this
// one network dependency is swapped, and no src file is touched.
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { PactV3, MatchersV3 } = require("@pact-foundation/pact");

const FAKE_TOKEN = "test-service-token";

// Stub clients/serviceToken.js. Must happen before clients/trips.js is required anywhere in
// this process, since trips.js builds its own token source once, at module-require time.
const serviceTokenPath = require.resolve("../src/clients/serviceToken");
require.cache[serviceTokenPath] = {
  id: serviceTokenPath,
  filename: serviceTokenPath,
  loaded: true,
  exports: {
    createServiceTokenSource: () => {
      const getToken = async () => FAKE_TOKEN;
      getToken.invalidate = () => {};
      return getToken;
    },
  },
};

const provider = new PactV3({
  consumer: "monolith",
  provider: "trips",
  // Inside monolith/, not a shared repo-root folder: this is what's actually mounted when these
  // tests run via `docker run -v "$(pwd)/monolith":/app ...` (same per-service mount pattern as
  // every npm install in this project), and it's also standard Pact convention (a contract lives
  // beside its consumer). Gitignored - see .gitignore's bare "pacts/" line.
  dir: path.resolve(__dirname, "../pacts"),
});

test("monolith -> Trips: GET /internal/trips/:id returns the fields the monolith reads", async () => {
  provider
    .given("a trip in status requested exists")
    .uponReceiving("a request for a requested trip")
    .withRequest({
      method: "GET",
      // The id itself is provider-state-dependent (see the file header): "7001" here is only the
      // placeholder example this mock uses; Stage B substitutes the real id of a trip it actually
      // creates. "${id}" is Pact's documented expression form - it looks up "id" in whatever
      // object the matching state handler (verify.js) returns.
      path: MatchersV3.fromProviderState("${id}", "/internal/trips/7001"),
      headers: {
        Authorization: MatchersV3.regex(/^Bearer .+$/, `Bearer ${FAKE_TOKEN}`),
      },
    })
    .willRespondWith({
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: {
        rider_id: MatchersV3.integer(1),
        driver_id: MatchersV3.nullValue(),
        status: MatchersV3.like("requested"),
      },
    });

  await provider.executeTest(async (mockserver) => {
    // config.js freezes its values at require time, so the env var has to be set - and any
    // earlier require of config/trips cleared - BEFORE requiring the real client below.
    process.env.TRIPS_URL = mockserver.url;
    delete require.cache[require.resolve("../src/config")];
    delete require.cache[require.resolve("../src/clients/trips")];

    const tripsClient = require("../src/clients/trips");
    // 7001 here is this mock's own placeholder id (see withRequest above) - the mock was told to
    // expect exactly that path, so the real client must still be called with it to match.
    const trip = await tripsClient.findTrip(7001, "pact-test-request-id");

    assert.equal(trip.rider_id, 1);
    assert.equal(trip.driver_id, null);
    assert.equal(trip.status, "requested");
  });
});
