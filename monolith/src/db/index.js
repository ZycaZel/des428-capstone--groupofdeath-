// Single shared better-sqlite3 connection. better-sqlite3 is synchronous, so every module that
// calls getDb() gets the *same* connection object — which is exactly what lets a service in one
// module (e.g. trips) open a db.transaction() that also writes through another module's
// repository (e.g. payments) and have it all commit or roll back as one unit.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const config = require("../config");
const logger = require("../logger");

let db;

function getDb() {
  if (db) return db;

  if (config.dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  }

  db = new Database(config.dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 3000");
  logger.info({ dbPath: config.dbPath }, "sqlite connection opened");
  return db;
}

function closeDb() {
  if (db) {
    db.close();
    db = undefined;
    logger.info("sqlite connection closed");
  }
}

module.exports = { getDb, closeDb };
