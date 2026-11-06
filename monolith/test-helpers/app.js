// Test bootstrap. Each test FILE is its own process under `node --test`, so calling this once at
// module scope in a file gives that file an isolated in-memory database (config.js defaults
// DB_PATH to ':memory:' when NODE_ENV=test) and a fresh Express app.
"use strict";

process.env.NODE_ENV = process.env.NODE_ENV || "test";

// Trips is its own service now; the monolith's own tests talk to a tiny fake of it (see fakeTrips.js).
// Must be set BEFORE src/config is first loaded.
const fakeTrips = require("./fakeTrips");
process.env.TRIPS_URL = process.env.TRIPS_URL || fakeTrips.url;

const { bootstrapDb } = require("../src/db/bootstrap");
const { buildApp } = require("../src/app");

function freshApp() {
  bootstrapDb();
  return buildApp();
}

module.exports = { freshApp, fakeTrips };
