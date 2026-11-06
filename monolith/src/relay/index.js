// The outbox relay — the working half the trip_events precursor is missing. It is the SOLE
// consumer of the `events` table: each tick claims every unprocessed event (a conditional UPDATE
// stamping processed_at, so a claim succeeds exactly once even if two relays ran) and dispatches
// it. Claim + dispatch happen in one transaction, so an event is delivered at-least-once and never
// marked processed unless its side effects committed.
//
// buildApp() never starts this (kept pure for tests). src/server.js starts it when
// config.relayAutostart is true; tests drive it explicitly via runRelayOnce()/drainRelay().
"use strict";

const { getDb } = require("../db");
const config = require("../config");
const logger = require("../logger");
const eventsRepo = require("../db/events");
const { dispatchEvent } = require("./dispatch");

function nowIso() {
  return new Date().toISOString();
}

// Process one batch of unprocessed events. Returns the number actually claimed + dispatched.
function runRelayOnce(batchSize = 100) {
  const pending = eventsRepo.listUnprocessed(batchSize);
  let processed = 0;
  for (const event of pending) {
    const done = getDb()
      .transaction(() => {
        // Claim first: if another tick already took it, changes === 0 and we skip cleanly.
        const claimed = eventsRepo.claim(event.id, nowIso());
        if (claimed === 0) return false;
        dispatchEvent(event);
        return true;
      })
      .immediate();
    if (done) processed += 1;
  }
  return processed;
}

// (The scheduled-trip sweeper that used to live here moved to the Trips service with the trips.)
let timer = null;

function startRelay() {
  if (timer) return timer;
  timer = setInterval(() => {
    try {
      runRelayOnce();
    } catch (err) {
      logger.error({ err }, "relay tick failed");
    }
  }, config.relayIntervalMs);
  timer.unref(); // never keep the process alive just for the relay
  logger.info({ intervalMs: config.relayIntervalMs }, "outbox relay started");
  return timer;
}

function stopRelay() {
  if (timer) {
    clearInterval(timer);
    timer = null;
    logger.info("outbox relay stopped");
  }
}

module.exports = { runRelayOnce, startRelay, stopRelay };
