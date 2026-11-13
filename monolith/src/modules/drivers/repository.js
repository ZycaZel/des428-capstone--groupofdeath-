"use strict";

const { getDb } = require("../../db");

function insertDriver({ email, passwordHash, name, vehiclePlate, vehicleModel, vehicleTypeId }) {
  const info = getDb()
    .prepare(
      `INSERT INTO drivers (email, password_hash, name, vehicle_plate, vehicle_model, vehicle_type_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(email, passwordHash, name, vehiclePlate, vehicleModel, vehicleTypeId ?? null);
  return info.lastInsertRowid;
}

function findByEmail(email) {
  return getDb().prepare("SELECT * FROM drivers WHERE email = ?").get(email);
}

function findById(id) {
  return getDb().prepare("SELECT * FROM drivers WHERE id = ?").get(id);
}

function updateStatus(id, status) {
  return getDb().prepare("UPDATE drivers SET status = ? WHERE id = ?").run(status, id).changes;
}

function updateLocation(id, lat, lng) {
  return getDb()
    .prepare("UPDATE drivers SET lat = ?, lng = ? WHERE id = ?")
    .run(lat, lng, id).changes;
}

function updateRatingAggregate(id, ratingAvg, ratingCount) {
  return getDb()
    .prepare("UPDATE drivers SET rating_avg = ?, rating_count = ? WHERE id = ?")
    .run(ratingAvg, ratingCount, id).changes;
}

// ---- Approval gate ----
function setApprovalStatus(id, status) {
  return getDb()
    .prepare("UPDATE drivers SET approval_status = ? WHERE id = ?")
    .run(status, id).changes;
}

function listByApprovalStatus(status, { limit, offset }) {
  if (status) {
    return getDb()
      .prepare("SELECT * FROM drivers WHERE approval_status = ? ORDER BY id ASC LIMIT ? OFFSET ?")
      .all(status, limit, offset);
  }
  return getDb().prepare("SELECT * FROM drivers ORDER BY id ASC LIMIT ? OFFSET ?").all(limit, offset);
}

function countByApprovalStatus(status) {
  if (status) {
    return getDb()
      .prepare("SELECT COUNT(*) AS n FROM drivers WHERE approval_status = ?")
      .get(status).n;
  }
  return getDb().prepare("SELECT COUNT(*) AS n FROM drivers").get().n;
}

// ---- Onboarding documents ----
// One row per (driver, document). Upsert so re-uploading a document resets it to pending review.
function upsertDocument({ driverId, documentId, reference }) {
  const info = getDb()
    .prepare(
      `INSERT INTO driver_documents (driver_id, document_id, reference, status)
       VALUES (?, ?, ?, 'pending')
       ON CONFLICT (driver_id, document_id)
       DO UPDATE SET reference = excluded.reference, status = 'pending', reviewed_by = NULL`
    )
    .run(driverId, documentId, reference);
  return info.lastInsertRowid;
}

function listDocuments(driverId) {
  return getDb()
    .prepare(
      `SELECT dd.*, d.slug AS document_slug, d.name AS document_name, d.is_required
       FROM driver_documents dd
       JOIN documents d ON d.id = dd.document_id
       WHERE dd.driver_id = ?
       ORDER BY d.id`
    )
    .all(driverId);
}

function approveAllDocuments(driverId, adminId) {
  return getDb()
    .prepare(
      "UPDATE driver_documents SET status = 'approved', reviewed_by = ? WHERE driver_id = ?"
    )
    .run(adminId, driverId).changes;
}

function findDocumentBySlug(slug) {
  return getDb().prepare("SELECT * FROM documents WHERE slug = ?").get(slug);
}

function listDocumentCatalog() {
  return getDb().prepare("SELECT * FROM documents ORDER BY id").all();
}

// Area B: undo a registration whose Keycloak account could not be created (compensating action).
function deleteById(id) {
  return getDb().prepare("DELETE FROM drivers WHERE id = ?").run(id);
}

module.exports = {
  deleteById,
  insertDriver,
  findByEmail,
  findById,
  updateStatus,
  updateLocation,
  updateRatingAggregate,
  setApprovalStatus,
  listByApprovalStatus,
  countByApprovalStatus,
  upsertDocument,
  listDocuments,
  approveAllDocuments,
  findDocumentBySlug,
  listDocumentCatalog,
};
