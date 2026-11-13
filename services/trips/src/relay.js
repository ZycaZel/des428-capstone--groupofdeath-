// Area C, step 2: the outbox relay.
//
// Trips writes every integration event (an event another service must act on: bid.accepted,
// trip.dispatched) to the `outbox` table IN THE SAME TRANSACTION as the state change. This relay
// reads unpublished rows in id order, publishes each to RabbitMQ (topic exchange "trips.events",
// routing key = event type), and stamps published_at only AFTER the broker confirms it has the
// message (publisher confirms).
//
//   * RabbitMQ down or frozen -> nothing is stamped; the rows wait in the table and the next tick
//     tries again. Nothing is lost.
//   * Crash between the broker's confirm and our stamp -> the row is published again next tick.
//     So delivery is AT-LEAST-ONCE; every message carries a unique event_id (messageId) and the
//     consumer drops a repeat it has already handled.
//   * Rows are published in id order and we stop at the first failure, so a later event never
//     overtakes an earlier one.
"use strict";

const amqp = require("amqplib");
const config = require("./config");
const db = require("./db");
const repo = require("./repository");

const EXCHANGE = "trips.events";
// Declared by BOTH sides (here and monolith/src/consumers/tripEvents.js), so the queue exists
// whichever service starts first: a message published before the consumer ever ran still waits.
const QUEUE = "monolith.trip-events";
const ROUTED_TYPES = ["bid.accepted", "trip.dispatched"];
const CONNECT_TIMEOUT_MS = 3000;
const CONFIRM_TIMEOUT_MS = 5000;

let conn = null;
let channel = null;

function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ level, service: "trips", msg, ...extra }));
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Drop the connection so the next tick starts clean (used after any publish problem).
async function reset() {
  const old = conn;
  conn = null;
  channel = null;
  if (old) {
    try {
      await old.close();
    } catch {
      /* already broken */
    }
  }
}

async function getChannel() {
  if (channel) return channel;
  const c = await withTimeout(amqp.connect(config.rabbitmqUrl, { timeout: CONNECT_TIMEOUT_MS }), CONNECT_TIMEOUT_MS, "rabbitmq connect");
  c.on("error", (err) => log("warn", "rabbitmq connection error", { err: err.message }));
  c.on("close", () => {
    if (conn === c) {
      conn = null;
      channel = null;
    }
  });
  const ch = await c.createConfirmChannel();
  ch.on("error", (err) => log("warn", "rabbitmq channel error", { err: err.message }));
  ch.on("close", () => {
    if (channel === ch) channel = null;
  });
  await ch.assertExchange(EXCHANGE, "topic", { durable: true });
  await ch.assertQueue(QUEUE, { durable: true });
  for (const type of ROUTED_TYPES) await ch.bindQueue(QUEUE, EXCHANGE, type);
  conn = c;
  channel = ch;
  log("info", "rabbitmq connected", { exchange: EXCHANGE });
  return channel;
}

function publishOne(ch, row) {
  const body = {
    event_id: row.event_id,
    type: row.type,
    aggregate_type: "trip",
    aggregate_id: row.trip_id,
    payload: JSON.parse(row.payload_json),
    occurred_at: row.created_at,
  };
  const sent = new Promise((resolve, reject) => {
    ch.publish(
      EXCHANGE,
      row.type,
      Buffer.from(JSON.stringify(body)),
      {
        persistent: true, // survives a broker restart once it is in a durable queue
        messageId: row.event_id, // the consumer de-duplicates on this
        type: row.type,
        contentType: "application/json",
        timestamp: Math.floor(Date.now() / 1000),
      },
      (err) => (err ? reject(err) : resolve()) // called when the broker confirms (or rejects)
    );
  });
  return withTimeout(sent, CONFIRM_TIMEOUT_MS, "rabbitmq confirm");
}

// One pass over the outbox. Returns how many rows were published.
async function relayOnce(limit = 50) {
  const rows = await repo.listUnpublished(db.pool, limit);
  if (rows.length === 0) return 0;

  let ch;
  try {
    ch = await getChannel();
  } catch (err) {
    await reset();
    log("warn", "rabbitmq unavailable; outbox rows wait", { pending: rows.length, err: err.message });
    return 0;
  }

  let published = 0;
  for (const row of rows) {
    try {
      await publishOne(ch, row);
    } catch (err) {
      await repo.recordPublishError(db.pool, row.id, err.message).catch(() => {});
      log("warn", "outbox publish failed; will retry", { outbox_id: row.id, type: row.type, err: err.message });
      await reset();
      break; // keep order: never publish a later event before this one
    }
    await repo.markPublished(db.pool, row.id, new Date().toISOString());
    published += 1;
  }
  if (published > 0) log("info", "outbox published", { count: published });
  return published;
}

async function close() {
  await reset();
}

module.exports = { relayOnce, close, EXCHANGE };
