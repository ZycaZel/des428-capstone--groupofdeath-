// Vehicle types: the fare-multiplier catalog a rider chooses from. resolveBySlug is the one every
// other module (pricing quote, trip request, driver register) calls to turn a client-supplied
// slug into a real row — an unknown slug is a clean 400, never a silent default.
"use strict";

const repository = require("./repository");
const { BadRequestError } = require("../../middleware/error");

const DEFAULT_SLUG = "economy";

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
  return repository.listAll().map(toPublic);
}

// Resolves a slug (defaulting to economy when omitted) to a full row. Throws 400 on an unknown
// slug so a typo never silently prices as economy.
function resolveBySlug(slug) {
  const wanted = slug || DEFAULT_SLUG;
  const row = repository.findBySlug(wanted);
  if (!row) {
    throw new BadRequestError(`unknown vehicle_type "${wanted}"`);
  }
  return row;
}

function getById(id) {
  return repository.findById(id);
}

module.exports = { list, resolveBySlug, getById, toPublic, DEFAULT_SLUG };
