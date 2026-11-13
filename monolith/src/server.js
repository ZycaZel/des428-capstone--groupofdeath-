// Boot: migrate + seed the database, build the app, listen, and shut down gracefully on
// SIGTERM/SIGINT (closing the HTTP server before closing the sqlite connection, so no request is
// mid-flight when the db handle disappears underneath it).
"use strict";

const config = require("./config");
const logger = require("./logger");
const { bootstrapDb } = require("./db/bootstrap");
const { closeDb } = require("./db");
const { buildApp } = require("./app");
const { startRelay, stopRelay } = require("./relay");
const { startConsumer, stopConsumer } = require("./consumers/tripEvents");
bootstrapDb();
const app = buildApp();

// The outbox relay runs in-process (buildApp keeps it out so tests stay deterministic). On a real
// boot it polls the `events` table and also sweeps due scheduled trips.
if (config.relayAutostart) {
  startRelay();
}

// Area C: take trip events (bid.accepted, trip.dispatched) from RabbitMQ into our outbox.
if (config.consumerAutostart) {
  startConsumer();
}

const server = app.listen(config.port, () => {
  logger.info({ port: config.port, nodeEnv: config.nodeEnv }, "bangkok-ride listening");
});

function shutdown(signal) {
  logger.info({ signal }, "shutting down");
  stopRelay();
  stopConsumer();
  server.close((err) => {
    if (err) {
      logger.error({ err }, "error while closing http server");
      process.exitCode = 1;
    }
    closeDb();
    process.exit(process.exitCode || 0);
  });

  // Force-exit if connections don't drain in time.
  setTimeout(() => {
    logger.warn("forced shutdown after timeout");
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

module.exports = { server, app };
