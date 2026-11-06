// Route :id params come in as strings; every route that takes a numeric id parses it through
// here so a non-numeric id (e.g. GET /trips/abc) is a clean 400 instead of a NaN reaching SQLite,
// which better-sqlite3 would otherwise reject with an opaque TypeError -> 500.
"use strict";

const { BadRequestError } = require("../middleware/error");

function parseId(raw, label = "id") {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError(`${label} must be a positive integer`);
  }
  return id;
}

module.exports = { parseId };
