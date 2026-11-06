// One call that gets a fresh, migrated, seeded database ready to serve. Used by src/server.js on
// real boot and by test/helpers/app.js to stand up an isolated in-process app per test file.
"use strict";

const { getDb } = require("./index");
const { migrate } = require("./migrate");
const { seed } = require("./seed");
const logger = require("../logger");

function bootstrapDb() {
  const db = getDb();
  migrate(db);
  seed(db);
  logger.info("database migrated and seeded");
  return db;
}

module.exports = { bootstrapDb };
