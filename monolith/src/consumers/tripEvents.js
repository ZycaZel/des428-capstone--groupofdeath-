// Area C, step 2: the consumer for events the Trips service publishes to RabbitMQ.
//
// Trips writes bid.accepted / trip.dispatched to its own outbox in the same transaction as the
// state change, and its relay publishes them to the "trips.events" exchange. This consumer takes
// them from the durable queue "monolith.trip-events" and puts each one into OUR outbox (the
// `events` table), where the existing relay (src/relay) turns it into notifications - exactly what
// POST /internal/events used to do over plain HTTP.
//
//   * At-least-once: the broker may deliver a message twice (e.g. Trips re-publishes after a crash,
//     or we die before acking). We remember every event_id in `consumed_messages`, in the SAME
//     transaction as the insert into `events`, so a repeat changes nothing - no double notification.
//   * We ack only AFTER that transaction commits. If we crash before acking, the broker redelivers.
//   * Monolith down: messages wait in the durable queue until we come back. Broker down: we retry
//     the connection every few seconds; Trips keeps the events in its outbox meanwhile.
//   * A malformed message (bad JSON, unknown type) can never succeed, so it is logged and dropped
//     instead of being redelivered forever.
"use strict";

const amqp = require("amqplib");
const config = require("../config");
const logger = require("../logger");
const { getDb } = require("../db");
const { insertEvent } = require("../db/events");

// Topology shared with services/trips/src/relay.js: both sides declare it (idempotent), so the
// queue exists whichever service starts first and no message is published into the void.
const EXCHANGE = "trips.events";
const QUEUE = "monolith.trip-events";
const ACCEPTED_TYPES = ["bid.accepted", "trip.dispatched"]; // same allow-list as POST /internal/events
const RECONNECT_MS = 3000;
const CONNECT_TIMEOUT_MS = 3000;

let conn = null;
let stopped = false;
let reconnectTimer = null;

function ensureInboxTable() {
  getDb().exec(
    `CREATE TABLE IF NOT EXISTS consumed_messages (
       message_id  TEXT PRIMARY KEY,
       type        TEXT NOT NULL,
       received_at TEXT NOT NULL
     )`
  );
}

function parse(msg) {
  let body;
  try {
    body = JSON.parse(msg.content.toString("utf8"));
  } catch {
    return null;
  }
  const ok =
    body &&
    typeof body.event_id === "string" &&
    ACCEPTED_TYPES.includes(body.type) &&
    Number.isInteger(body.aggregate_id) &&
    body.payload !== null &&
    typeof body.payload === "object";
  return ok ? body : null;
}

// One transaction: remember the event_id AND queue the notification event, or neither.
// Returns "stored" the first time, "duplicate" for any repeat of the same event_id.
function store(event) {
  const db = getDb();
  return db
    .transaction(() => {
      const seen = db
        .prepare("INSERT OR IGNORE INTO consumed_messages (message_id, type, received_at) VALUES (?, ?, ?)")
        .run(event.event_id, event.type, new Date().toISOString());
      if (seen.changes === 0) return "duplicate";
      insertEvent(event.type, "trip", event.aggregate_id, event.payload);
      return "stored";
    })
    .immediate();
}

function onMessage(ch, msg) {
  if (msg === null) return; // the broker cancelled our consumer; the close handler reconnects
  const event = parse(msg);
  if (!event) {
    logger.error({ content: msg.content.toString("utf8").slice(0, 200) }, "malformed trip event dropped");
    ch.ack(msg);
    return;
  }
  try {
    const result = store(event);
    ch.ack(msg); // only after our transaction committed
    logger.info({ event_id: event.event_id, type: event.type, trip_id: event.aggregate_id, result }, "trip event consumed");
  } catch (err) {
    // Our database failed: give the message back, a little later, so it is retried.
    logger.error({ err, event_id: event.event_id }, "trip event not stored; will be redelivered");
    setTimeout(() => {
      try {
        ch.nack(msg, false, true);
      } catch {
        /* channel already closed: the broker redelivers anyway */
      }
    }, 1000);
  }
}

function scheduleReconnect() {
  if (stopped || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}

async function connect() {
  if (stopped) return;
  let c;
  try {
    c = await amqp.connect(config.rabbitmqUrl, { timeout: CONNECT_TIMEOUT_MS });
    c.on("error", (err) => logger.warn({ err: err.message }, "rabbitmq connection error"));
    c.on("close", () => {
      if (conn === c) conn = null;
      if (!stopped) {
        logger.warn("rabbitmq connection closed; consumer will reconnect");
        scheduleReconnect();
      }
    });
    const ch = await c.createChannel();
    await ch.assertExchange(EXCHANGE, "topic", { durable: true });
    await ch.assertQueue(QUEUE, { durable: true });
    for (const type of ACCEPTED_TYPES) await ch.bindQueue(QUEUE, EXCHANGE, type);
    await ch.prefetch(10);
    await ch.consume(QUEUE, (msg) => onMessage(ch, msg), { noAck: false });
    conn = c;
    logger.info({ queue: QUEUE, exchange: EXCHANGE }, "trip-events consumer started");
  } catch (err) {
    logger.warn({ err: err.message }, "rabbitmq unavailable; consumer will retry");
    if (c) {
      try {
        await c.close();
      } catch {
        /* already closed */
      }
    }
    scheduleReconnect();
  }
}

function startConsumer() {
  stopped = false;
  ensureInboxTable();
  connect();
}

async function stopConsumer() {
  stopped = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (conn) {
    try {
      await conn.close();
    } catch {
      /* already closed */
    }
    conn = null;
  }
}

module.exports = { startConsumer, stopConsumer, EXCHANGE, QUEUE };
