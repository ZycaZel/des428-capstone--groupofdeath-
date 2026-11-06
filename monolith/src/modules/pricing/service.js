// Fare quoting. This is the one piece of business logic every other module (trips, at request
// time and again at completion) calls into, so it stays pure and side-effect-free except for the
// zone lookup, which is a read.
"use strict";

const config = require("../../config");
const repository = require("./repository");
const vehiclesService = require("../vehicles/service");
const { resolveZoneName } = require("./zones");
const { AppError } = require("../../middleware/error");

const EARTH_RADIUS_KM = 6371;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

// Great-circle distance between two lat/lng points, in kilometers.
function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

function estimateMinutes(distanceKm) {
  return (distanceKm / config.pricing.avgSpeedKmh) * 60;
}

// fare_cents = round(base + per_km*distance_km + per_min*est_minutes) * zone.surge_multiplier,
// then rounded again so a non-integer surge multiplier (e.g. 1.8x) still lands on a whole cent —
// fare_cents is an INTEGER column, so the API can never emit a fractional amount.
function computeFareCents(distanceKm, estMinutes, surgeMultiplier) {
  const subtotal = Math.round(
    config.pricing.baseFareCents +
      config.pricing.perKmCents * distanceKm +
      config.pricing.perMinuteCents * estMinutes
  );
  return Math.round(subtotal * surgeMultiplier);
}

// Resolves the pricing zone a pickup point falls in, guaranteed to return a real `zones` row
// (falls back to Bangkok Metro) since trips.zone_id is NOT NULL.
function resolveZoneForPoint(lat, lng) {
  const zoneName = resolveZoneName(lat, lng);
  const zone = repository.findZoneByName(zoneName);
  if (!zone) {
    // Seed data and zones.js are supposed to be in lockstep; if they drift this is a server bug,
    // not a client error.
    throw new AppError(500, `zone "${zoneName}" is not seeded`);
  }
  return zone;
}

function quote({ pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType }) {
  const distanceKm = haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng);
  const estMinutes = estimateMinutes(distanceKm);
  const zone = resolveZoneForPoint(pickupLat, pickupLng);
  // Default 'economy' (×1.0) reproduces the original fares exactly; an unknown slug is a 400.
  const vt = vehiclesService.resolveBySlug(vehicleType);
  const fareCents = computeFareCents(distanceKm, estMinutes, zone.surge_multiplier * vt.fare_multiplier);
  return {
    distance_km: Number(distanceKm.toFixed(3)),
    est_minutes: Number(estMinutes.toFixed(1)),
    zone_id: zone.id,
    zone_name: zone.name,
    surge_multiplier: zone.surge_multiplier,
    vehicle_type: vt.slug,
    vehicle_multiplier: vt.fare_multiplier,
    fare_cents: fareCents,
  };
}

module.exports = {
  haversineKm,
  estimateMinutes,
  computeFareCents,
  resolveZoneForPoint,
  quote,
  listZones: repository.listZones,
};
