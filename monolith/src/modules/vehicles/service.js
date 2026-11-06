// Vehicle types: the fare-multiplier catalog a rider chooses from.
//
// The catalog now LIVES IN THE PRICING SERVICE (services/pricing, its own database). This module
// keeps the same functions as before so its many synchronous callers (driver registration and
// profile, trip listing, web pages) did not have to change, but it reads from the in-memory copy
// that src/clients/pricing.js loads from Pricing and refreshes in the background.
"use strict";

const pricingClient = require("../../clients/pricing");
const { BadRequestError } = require("../../middleware/error");

const DEFAULT_SLUG = "economy";

function rows() {
  return pricingClient.cachedCatalog().vehicle_types;
}

function toPublic(row) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    fare_multiplier: row.fare_multiplier,
    max_seats: row.max_seats,
  };
}

function list() {
  return rows().map(toPublic);
}

// Unknown slug -> 400, never a silent default (same rule as before).
function resolveBySlug(slug) {
  const wanted = slug || DEFAULT_SLUG;
  const row = rows().find((r) => r.slug === wanted);
  if (!row) {
    throw new BadRequestError(`unknown vehicle_type "${wanted}"`);
  }
  return row;
}

function getById(id) {
  return rows().find((r) => r.id === id);
}

module.exports = { list, resolveBySlug, getById, toPublic, DEFAULT_SLUG };
