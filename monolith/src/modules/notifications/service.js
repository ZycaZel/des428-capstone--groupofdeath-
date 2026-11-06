// Notifications: the relay's user-facing output, plus the read APIs. `notify` is a plain
// synchronous insert intended to be called from inside the relay's per-event transaction, so a
// notification and the state that triggered it commit together.
"use strict";

const repository = require("./repository");
const { NotFoundError, ForbiddenError } = require("../../middleware/error");

function nowIso() {
  return new Date().toISOString();
}

function toPublicNotification(row) {
  return {
    id: row.id,
    recipient_role: row.recipient_role,
    recipient_id: row.recipient_id,
    type: row.type,
    title: row.title,
    body: row.body,
    trip_id: row.trip_id,
    read_at: row.read_at,
    created_at: row.created_at,
  };
}

// Called from inside a transaction (the relay's, typically). No I/O — just the insert.
function notify({ recipientRole, recipientId, type, title, body, tripId }) {
  return repository.insertNotification({ recipientRole, recipientId, type, title, body, tripId });
}

function actorAccount(auth) {
  return { role: auth.role, id: auth.sub };
}

function list(auth, { page, size }) {
  const { role, id } = actorAccount(auth);
  const offset = (page - 1) * size;
  const rows = repository.listForRecipient(role, id, { limit: size, offset });
  const total = repository.countForRecipient(role, id);
  const unread = repository.countUnread(role, id);
  return { items: rows.map(toPublicNotification), total, unread, page, size };
}

function markRead(notificationId, auth) {
  const { role, id } = actorAccount(auth);
  const notification = repository.findById(notificationId);
  if (!notification) throw new NotFoundError(`notification ${notificationId} not found`);
  if (notification.recipient_role !== role || notification.recipient_id !== id) {
    throw new ForbiddenError("this notification does not belong to you");
  }
  repository.markRead(notificationId, role, id, nowIso());
  return toPublicNotification(repository.findById(notificationId));
}

function unreadCount(role, id) {
  return repository.countUnread(role, id);
}

module.exports = { notify, list, markRead, unreadCount, toPublicNotification };
