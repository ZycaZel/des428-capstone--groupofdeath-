// The WORKING outbox (the `events` table), distinct from the untouched `trip_events` precursor.
// Every NEW async concern — review-aggregate recompute, bid-accept fan-out, scheduled dispatch,
// wallet/payment notifications — calls insertEvent() in the SAME db.transaction as its state
// change. src/relay is the sole consumer: it claims a row by stamping processed_at exactly once
// (a conditional UPDATE), so an event is dispatched at-least-once and never processed twice.
"use strict";

const { getDb } = require("./index");

// MUST be called inside the caller's transaction, alongside the state change it describes — that
// is what makes the outbox transactionally consistent with the write that produced it.
function insertEvent(type, aggregateType, aggregateId, payload) {
  const info = getDb()
    .prepare(
      `INSERT INTO events (type, aggregate_type, aggregate_id, payload_json)
       VALUES (?, ?, ?, ?)`
    )
    .run(type, aggregateType, aggregateId, JSON.stringify(payload));
  return info.lastInsertRowid;
}

function listUnprocessed(limit = 100) {
  return getDb()
    .prepare("SELECT * FROM events WHERE processed_at IS NULL ORDER BY id ASC LIMIT ?")
    .all(limit);
}

// THE claim: exactly one relay tick can flip an unprocessed event to processed. changes === 1 on
// the winning claim, 0 on any subsequent attempt — the same conditional-UPDATE pattern the trip
// accept race uses, applied to event delivery so a handler runs at-most-once.
function claim(id, at) {
  return getDb()
    .prepare("UPDATE events SET processed_at = ? WHERE id = ? AND processed_at IS NULL")
    .run(at, id).changes;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM events WHERE id = ?").get(id);
}

function countUnprocessed() {
  return getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE processed_at IS NULL").get().n;
}

module.exports = { insertEvent, listUnprocessed, claim, findById, countUnprocessed };
