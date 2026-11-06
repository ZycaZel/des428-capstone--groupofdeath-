// Pure fare maths, moved unchanged from the monolith (src/modules/pricing/service.js + zones.js).
// No database, no HTTP: given numbers in, numbers out. Keeping it pure is what lets the same
// formula serve both the public quote and the internal fare-at-completion call.
"use strict";

const RULES = Object.freeze({
  baseFareCents: 3500,
  perKmCents: 900,
  perMinuteCents: 200,
  avgSpeedKmh: 25, // average moving speed used to estimate minutes from distance
});

const EARTH_RADIUS_KM = 6371;

// Zone geography: which zone a pickup point falls in. Checked most-specific first;
// Bangkok Metro is the catch-all and must stay last. The surge NUMBER lives in the zones table;
// the BOUNDARY lives here in code, so the two can change independently (same as the monolith).
const ZONE_BOXES = [
  { name: "Suvarnabhumi Airport", box: { minLat: 13.67, maxLat: 13.7, minLng: 100.73, maxLng: 100.76 } },
  { name: "Sukhumvit", box: { minLat: 13.72, maxLat: 13.75, minLng: 100.55, maxLng: 100.6 } },
  { name: "Silom", box: { minLat: 13.72, maxLat: 13.74, minLng: 100.52, maxLng: 100.54 } },
  { name: "Bangkok Metro", box: { minLat: 13.5, maxLat: 13.9, minLng: 100.3, maxLng: 100.9 } },
];
const FALLBACK_ZONE_NAME = "Bangkok Metro";

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

// Great-circle distance between two points, in km.
function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function estimateMinutes(distanceKm) {
  return (distanceKm / RULES.avgSpeedKmh) * 60;
}

// fare = round(base + perKm*km + perMin*min) * multiplier, rounded again to a whole cent.
function computeFareCents(distanceKm, estMinutes, multiplier) {
  const subtotal = Math.round(
    RULES.baseFareCents + RULES.perKmCents * distanceKm + RULES.perMinuteCents * estMinutes
  );
  return Math.round(subtotal * multiplier);
}

function resolveZoneName(lat, lng) {
  for (const z of ZONE_BOXES) {
    const b = z.box;
    if (lat >= b.minLat && lat <= b.maxLat && lng >= b.minLng && lng <= b.maxLng) return z.name;
  }
  return FALLBACK_ZONE_NAME;
}

module.exports = { RULES, haversineKm, estimateMinutes, computeFareCents, resolveZoneName };
