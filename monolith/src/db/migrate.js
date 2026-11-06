// Applies schema.sql to the given connection. Called on every boot — this monolith reseeds
// from scratch each time it starts, which is what keeps a fresh `docker compose up` deterministic.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SCHEMA_PATH = path.join(__dirname, "schema.sql");

function migrate(db) {
  const sql = fs.readFileSync(SCHEMA_PATH, "utf8");
  db.exec(sql);
}

module.exports = { migrate };
