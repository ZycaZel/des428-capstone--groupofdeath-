// "Complete a trip" from the monolith's point of view: the Trips service calls our
// POST /internal/settlements, which charges the rider and credits the driver in one transaction.
// Tests call it directly to put real money movements on the books.
"use strict";
const { internalAuthHeader } = require("../test/support-internal-auth"); // Area B

const request = require("supertest");

let nextTripId = 8001;

async function settle(app, { riderId, driverId, fareCents, tripId = nextTripId++ }) {
  const res = await request(app)
    .post("/internal/settlements").set(internalAuthHeader())
    .send({ trip_id: tripId, rider_id: riderId, driver_id: driverId, fare_cents: fareCents });
  return { tripId, status: res.status, body: res.body };
}

module.exports = { settle };
