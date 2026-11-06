// Test bootstrap. Each test FILE is its own process under `node --test`, so calling this once at
// module scope in a file gives that file an isolated in-memory database (config.js defaults
// DB_PATH to ':memory:' when NODE_ENV=test) and a fresh Express app.
"use strict";

process.env.NODE_ENV = process.env.NODE_ENV || "test";

const { bootstrapDb } = require("../src/db/bootstrap");
const { buildApp } = require("../src/app");

function freshApp() {
  bootstrapDb();
  return buildApp();
}

module.exports = { freshApp };
