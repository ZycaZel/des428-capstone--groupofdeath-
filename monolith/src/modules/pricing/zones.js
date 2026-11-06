// Zone geography. The `zones` table (schema.sql) only carries id/name/surge_multiplier — that is
// the exact column set specified for this course, with no lat/lng columns. So "which zone is
// this pickup point in" is resolved here, in application code, against small static bounding
// boxes, and the zones table stays the single source of truth for *pricing* (the surge number),
// which is the part that's allowed to change without a schema migration.
//
// Boxes are checked most-specific-first; BANGKOK_METRO is the catch-all and must stay last since
// every other box is geographically inside it.
"use strict";

const ZONES = [
  {
    name: "Suvarnabhumi Airport",
    surgeMultiplier: 1.8,
    box: { minLat: 13.67, maxLat: 13.7, minLng: 100.73, maxLng: 100.76 },
  },
  {
    name: "Sukhumvit",
    surgeMultiplier: 1.0,
    box: { minLat: 13.72, maxLat: 13.75, minLng: 100.55, maxLng: 100.6 },
  },
  {
    name: "Silom",
    surgeMultiplier: 1.0,
    box: { minLat: 13.72, maxLat: 13.74, minLng: 100.52, maxLng: 100.54 },
  },
  {
    name: "Bangkok Metro",
    surgeMultiplier: 1.0,
    box: { minLat: 13.5, maxLat: 13.9, minLng: 100.3, maxLng: 100.9 },
  },
];

const FALLBACK_ZONE_NAME = "Bangkok Metro";

function inBox(lat, lng, box) {
  return lat >= box.minLat && lat <= box.maxLat && lng >= box.minLng && lng <= box.maxLng;
}

// Returns the zone NAME whose box contains (lat, lng); falls back to Bangkok Metro so every
// coordinate — including ones outside the seeded boxes — always resolves to a real zone.
function resolveZoneName(lat, lng) {
  for (const zone of ZONES) {
    if (inBox(lat, lng, zone.box)) return zone.name;
  }
  return FALLBACK_ZONE_NAME;
}

module.exports = { ZONES, FALLBACK_ZONE_NAME, resolveZoneName };
