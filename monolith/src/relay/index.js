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
const tripsRepository = require("../modules/trips/repository");
const { insertEvent: insertOutboxEvent } = require("../db/events");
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

// Scheduled dispatch: flip due scheduled trips to 'requested', emitting the lifecycle event on the
// precursor and a working-outbox event so the relay notifies the rider. Conditional UPDATE, so a
// trip already dispatched manually is a clean no-op. Returns the number dispatched.
function dispatchDueScheduledTrips(now = nowIso()) {
  const due = tripsRepository.listDueScheduled(now);
  let dispatched = 0;
  for (const trip of due) {
    const done = getDb()
      .transaction(() => {
        const changes = tripsRepository.dispatchScheduledAtomic(trip.id);
        if (changes === 0) return false;
        tripsRepository.insertEvent(trip.id, "trip.requested", {
          trip_id: trip.id,
          dispatched: true,
          via: "scheduler",
        });
        insertOutboxEvent("trip.dispatched", "trip", trip.id, {
          rider_id: trip.rider_id,
          trip_id: trip.id,
        });
        return true;
      })
      .immediate();
    if (done) dispatched += 1;
  }
  return dispatched;
}

let timer = null;

function startRelay() {
  if (timer) return timer;
  timer = setInterval(() => {
    try {
      dispatchDueScheduledTrips();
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

module.exports = { runRelayOnce, dispatchDueScheduledTrips, startRelay, stopRelay };
