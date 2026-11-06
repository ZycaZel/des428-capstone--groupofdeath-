// SQL only. insertNotification is called from inside the relay's per-event transaction, so it
// stays plain synchronous SQL with no I/O.
"use strict";

const { getDb } = require("../../db");

function insertNotification({ recipientRole, recipientId, type, title, body, tripId }) {
  const info = getDb()
    .prepare(
      `INSERT INTO notifications (recipient_role, recipient_id, type, title, body, trip_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(recipientRole, recipientId, type, title, body, tripId ?? null);
  return info.lastInsertRowid;
}

function findById(id) {
  return getDb().prepare("SELECT * FROM notifications WHERE id = ?").get(id);
}

function listForRecipient(recipientRole, recipientId, { limit, offset }) {
  return getDb()
    .prepare(
      `SELECT * FROM notifications
       WHERE recipient_role = ? AND recipient_id = ?
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(recipientRole, recipientId, limit, offset);
}

function countForRecipient(recipientRole, recipientId) {
  return getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM notifications WHERE recipient_role = ? AND recipient_id = ?"
    )
    .get(recipientRole, recipientId).n;
}

function countUnread(recipientRole, recipientId) {
  return getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM notifications
       WHERE recipient_role = ? AND recipient_id = ? AND read_at IS NULL`
    )
    .get(recipientRole, recipientId).n;
}

function markRead(id, recipientRole, recipientId, at) {
  return getDb()
    .prepare(
      `UPDATE notifications SET read_at = ?
       WHERE id = ? AND recipient_role = ? AND recipient_id = ? AND read_at IS NULL`
    )
    .run(at, id, recipientRole, recipientId).changes;
}

module.exports = {
  insertNotification,
  findById,
  listForRecipient,
  countForRecipient,
  countUnread,
  markRead,
};
