// Calls to the Pricing service (services/pricing). Same contract the monolith used before Trips left it.
"use strict";

const config = require("../config");
const { callJson } = require("./http");

const { createServiceTokenSource } = require("./serviceToken");
const { UnavailableError } = require("../errors");

// Area B: Trips calls Pricing as itself (Keycloak client "trips-service", aud=pricing-api).
const serviceToken = createServiceTokenSource({ ...config.serviceClient, timeoutMs: config.httpTimeoutMs });

async function call(method, path, body, requestId) {
  let token;
  try {
    token = await serviceToken();
  } catch (err) {
    console.error(JSON.stringify({ level: "error", service: "trips", msg: "could not get a service token from Keycloak", requestId, err: err.message }));
    throw new UnavailableError("pricing service unavailable");
  }
  try {
    return await callJson("pricing", config.pricingUrl, method, path, body, requestId, token);
  } catch (err) {
    if (err.tokenRejected === undefined) throw err;
    // Our cached token was refused (e.g. Keycloak restarted with new keys): get a fresh one, try once more.
    serviceToken.invalidate();
    return callJson("pricing", config.pricingUrl, method, path, body, requestId, await serviceToken());
  }
}

// Distance (unrounded), zone id and vehicle-type id for a new trip. 400 on an unknown vehicle_type.
function locate(input, requestId) {
  return call("POST", "/internal/locate", {
    pickup_lat: input.pickup_lat,
    pickup_lng: input.pickup_lng,
    dropoff_lat: input.dropoff_lat,
    dropoff_lng: input.dropoff_lng,
    vehicle_type: input.vehicle_type,
  }, requestId);
}

// The fare to charge at completion, from what the trip stored at request time.
async function fareFor(trip, requestId) {
  const r = await call("POST", "/internal/fare", {
    distance_km: trip.distance_km,
    zone_id: trip.zone_id,
    vehicle_type_id: trip.vehicle_type_id,
  }, requestId);
  return r.fare_cents;
}

// Vehicle-type slug -> id (for the "available trips" filter). Tiny reference data, cached 60 s.
let cache = null;
let cachedAt = 0;
async function vehicleTypeIdForSlug(slug, requestId) {
  if (!cache || Date.now() - cachedAt > 60_000) {
    cache = await call("GET", "/internal/catalog", undefined, requestId);
    cachedAt = Date.now();
  }
  const vt = cache.vehicle_types.find((v) => v.slug === slug);
  return vt ? vt.id : null;
}

module.exports = { locate, fareFor, vehicleTypeIdForSlug };
