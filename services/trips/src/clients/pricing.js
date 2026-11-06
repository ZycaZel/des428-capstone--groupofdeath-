// Calls to the Pricing service (services/pricing). Same contract the monolith used before Trips left it.
"use strict";

const config = require("../config");
const { callJson } = require("./http");

const call = (method, path, body, requestId) => callJson("pricing", config.pricingUrl, method, path, body, requestId);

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
