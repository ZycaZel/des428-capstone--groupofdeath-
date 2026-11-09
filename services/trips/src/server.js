// Boot: wait for our Postgres, create + seed our tables, start the scheduled-trip sweeper, listen.
"use strict";

const config = require("./config");
const db = require("./db");
const service = require("./service");
const relay = require("./relay");
const { buildApp } = require("./app");

async function waitForDb(attempts = 30) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await db.ping();
      return;
    } catch (err) {
      // Log WHY (wrong password, wrong host, not started yet...), not just that it failed.
      console.log(JSON.stringify({ level: "warn", service: "trips", msg: "database not ready", attempt: i, err: err.message }));
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error("database never became ready");
}

let sweeping = false;
function startScheduler() {
  const timer = setInterval(async () => {
    if (sweeping) return; // never overlap two sweeps
    sweeping = true;
    try {
      await service.dispatchDueScheduledTrips();
    } catch (err) {
      console.error(JSON.stringify({ level: "error", service: "trips", msg: "scheduler tick failed", err: err.message }));
    } finally {
      sweeping = false;
    }
  }, config.schedulerIntervalMs);
  timer.unref();
  return timer;
}

// Finishes completion sagas that a crash or an outage left half-way (see service.recoverStuckSagas).
let recovering = false;
function startSagaRecovery() {
  const intervalMs = Number(process.env.SAGA_RECOVERY_INTERVAL_MS || 5000);
  const timer = setInterval(async () => {
    if (recovering) return; // never overlap two sweeps
    recovering = true;
    try {
      await service.recoverStuckSagas();
    } catch (err) {
      console.error(JSON.stringify({ level: "error", service: "trips", msg: "saga recovery tick failed", err: err.message }));
    } finally {
      recovering = false;
    }
  }, intervalMs);
  timer.unref();
  return timer;
}

// Area C step 2: publish outbox rows to RabbitMQ (see src/relay.js).
let relaying = false;
function startOutboxRelay() {
  const timer = setInterval(async () => {
    if (relaying) return;
    relaying = true;
    try {
      await relay.relayOnce();
    } catch (err) {
      console.error(JSON.stringify({ level: "error", service: "trips", msg: "outbox relay tick failed", err: err.message }));
    } finally {
      relaying = false;
    }
  }, config.outboxIntervalMs);
  timer.unref();
  return timer;
}

async function main() {
  await waitForDb();
  await db.migrateAndSeed();
  const timer = config.schedulerAutostart ? startScheduler() : null;
  const sagaTimer = config.schedulerAutostart ? startSagaRecovery() : null;
  const outboxTimer = config.schedulerAutostart ? startOutboxRelay() : null;
  const server = buildApp().listen(config.port, () => {
    console.log(JSON.stringify({ level: "info", service: "trips", msg: "listening", port: config.port }));
  });

  const shutdown = () => {
    if (timer) clearInterval(timer);
    if (sagaTimer) clearInterval(sagaTimer);
    if (outboxTimer) clearInterval(outboxTimer);
    relay.close();
    server.close(() => db.pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(JSON.stringify({ level: "error", service: "trips", msg: "failed to start", err: err.message }));
  process.exit(1);
});
