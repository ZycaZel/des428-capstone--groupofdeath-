// Area E, Stage A (Pact consumer test): Trips -> Pricing, POST /internal/locate.
//
// Calls the REAL client function (clients/pricing.js: locate), not a hand-written fetch, against
// Pact's mock server standing in for Pricing. The contract lists ONLY the fields Trips actually
// reads off the response - checked by grepping every access, not assumed: src/service.js's
// requestTrip() reads located.zone_id, located.vehicle_type_id and located.distance_km when
// building the new trip row and its outbox event. fare_cents and vehicle_type (both present in
// Pricing's real response) are never read here, so neither is asserted.
//
// locate() mints a real Keycloak service token before every call (clients/serviceToken.js),
// same as the monolith -> Trips side (see monolith/test/pact/trips-consumer.pact.js for the full
// reasoning). Same fix here: stub the token source with a fixed fake string via the require
// cache, installed before clients/pricing.js is ever required. The real locate(), the real
// call(), the real config module all run unmodified.
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { PactV3, MatchersV3 } = require("@pact-foundation/pact");

const FAKE_TOKEN = "test-service-token";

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
  consumer: "trips",
  provider: "pricing",
  // Inside services/trips/, not a shared repo-root folder - see the matching comment in
  // monolith/test/pact/trips-consumer.pact.js for why.
  dir: path.resolve(__dirname, "../pacts"),
});

test("Trips -> Pricing: POST /internal/locate returns the fields Trips reads", async () => {
  const requestBody = {
    pickup_lat: 13.7563,
    pickup_lng: 100.5018,
    dropoff_lat: 13.7466,
    dropoff_lng: 100.5393,
    vehicle_type: "economy",
  };

  provider
    .given("zones and vehicle types are seeded")
    .uponReceiving("a locate request for a new trip")
    .withRequest({
      method: "POST",
      path: "/internal/locate",
      headers: {
        "Content-Type": "application/json",
        Authorization: MatchersV3.regex(/^Bearer .+$/, `Bearer ${FAKE_TOKEN}`),
      },
      body: requestBody,
    })
    .willRespondWith({
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: {
        distance_km: MatchersV3.decimal(3.234),
        zone_id: MatchersV3.integer(2),
        vehicle_type_id: MatchersV3.integer(1),
      },
    });

  await provider.executeTest(async (mockserver) => {
    process.env.PRICING_URL = mockserver.url;
    delete require.cache[require.resolve("../src/config")];
    delete require.cache[require.resolve("../src/clients/pricing")];

    const pricingClient = require("../src/clients/pricing");
    const located = await pricingClient.locate(requestBody, "pact-test-request-id");

    assert.equal(located.zone_id, 2);
    assert.equal(located.vehicle_type_id, 1);
    assert.equal(typeof located.distance_km, "number");
  });
});
