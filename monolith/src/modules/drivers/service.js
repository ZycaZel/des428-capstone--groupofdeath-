"use strict";

const bcrypt = require("bcryptjs");
const config = require("../../config");
const { getDb } = require("../../db");
const repository = require("./repository");
const vehiclesService = require("../vehicles/service");
const keycloak = require("../../clients/keycloak"); // Area B: sessions come from Keycloak
const {
  ConflictError,
  UnauthorizedError,
  NotFoundError,
  ForbiddenError,
  BadRequestError,
} = require("../../middleware/error");

function toPublicDriver(row) {
  const vehicleType = row.vehicle_type_id ? vehiclesService.getById(row.vehicle_type_id) : null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    vehicle_plate: row.vehicle_plate,
    vehicle_model: row.vehicle_model,
    vehicle_type_id: row.vehicle_type_id,
    vehicle_type: vehicleType ? vehicleType.slug : null,
    approval_status: row.approval_status,
    status: row.status,
    lat: row.lat,
    lng: row.lng,
    rating_avg: row.rating_avg,
    rating_count: row.rating_count,
    created_at: row.created_at,
  };
}

async function register({ email, password, name, vehicle_plate, vehicle_model, vehicle_type }) {
  if (repository.findByEmail(email)) {
    throw new ConflictError(`email ${email} is already registered`);
  }
  const vehicleType = vehiclesService.resolveBySlug(vehicle_type); // 400 on unknown slug
  const passwordHash = bcrypt.hashSync(password, config.bcryptRounds);
  const id = repository.insertDriver({
    email,
    passwordHash,
    name,
    vehiclePlate: vehicle_plate,
    vehicleModel: vehicle_model,
    vehicleTypeId: vehicleType.id,
  });
  // Area B: the same person also needs a Keycloak account, or they could never sign in. If Keycloak
  // refuses, undo the local insert (compensating action) so no half-made account is left behind.
  try {
    await keycloak.upsertUser({ email, password, name, rideId: id, role: "driver" });
  } catch (err) {
    repository.deleteById(id);
    throw err;
  }
  // A newly registered driver is 'pending' (schema default) — they cannot accept or bid until an
  // admin approves their documents.
  return toPublicDriver(repository.findById(id));
}

async function login({ email, password }) {
  const driver = repository.findByEmail(email);
  if (!driver || !bcrypt.compareSync(password, driver.password_hash)) {
    throw new UnauthorizedError("invalid email or password");
  }
  // Area B: the session comes from Keycloak (RS256, 5-minute access token + refresh token).
  return keycloak.passwordGrant(email, password);
}

function getMe(driverId) {
  const driver = repository.findById(driverId);
  if (!driver) throw new NotFoundError("driver not found");
  return toPublicDriver(driver);
}

function updateStatus(driverId, status) {
  const driver = repository.findById(driverId);
  if (!driver) throw new NotFoundError("driver not found");
  repository.updateStatus(driverId, status);
  return toPublicDriver(repository.findById(driverId));
}

function updateLocation(driverId, lat, lng) {
  const driver = repository.findById(driverId);
  if (!driver) throw new NotFoundError("driver not found");
  repository.updateLocation(driverId, lat, lng);
  return toPublicDriver(repository.findById(driverId));
}

function requireExisting(driverId) {
  const driver = repository.findById(driverId);
  if (!driver) throw new NotFoundError("driver not found");
  return driver;
}

// THE authorization gate — distinct from authentication. A driver may hold a perfectly valid JWT
// (authenticated) yet still be barred from accepting or bidding until an admin has approved them
// (not authorized). O(1): reads the denormalized flag, not the documents.
function assertApproved(driverId) {
  const driver = repository.findById(driverId);
  if (!driver) throw new NotFoundError("driver not found");
  if (driver.approval_status !== "approved") {
    throw new ForbiddenError("driver not approved");
  }
  return driver;
}

// ---- Onboarding documents ----
function upsertDocument(driverId, { document_slug, reference }) {
  requireExisting(driverId);
  const doc = repository.findDocumentBySlug(document_slug);
  if (!doc) throw new BadRequestError(`unknown document type "${document_slug}"`);
  repository.upsertDocument({ driverId, documentId: doc.id, reference });
  return listDocuments(driverId);
}

function toPublicDocument(row) {
  return {
    id: row.id,
    document_slug: row.document_slug,
    document_name: row.document_name,
    is_required: row.is_required === 1,
    reference: row.reference,
    status: row.status,
    reviewed_by: row.reviewed_by,
    created_at: row.created_at,
  };
}

function listDocuments(driverId) {
  const driver = requireExisting(driverId);
  return {
    approval_status: driver.approval_status,
    documents: repository.listDocuments(driverId).map(toPublicDocument),
  };
}

// Admin approval: approve every uploaded document AND flip the O(1) gate flag, in one transaction
// so the evidence and the effective gate can never disagree.
function approve(driverId, adminId) {
  requireExisting(driverId);
  const run = getDb().transaction(() => {
    repository.approveAllDocuments(driverId, adminId ?? null);
    repository.setApprovalStatus(driverId, "approved");
    return toPublicDriver(repository.findById(driverId));
  });
  return run.immediate();
}

function reject(driverId) {
  requireExisting(driverId);
  repository.setApprovalStatus(driverId, "rejected");
  return toPublicDriver(repository.findById(driverId));
}

module.exports = {
  register,
  login,
  getMe,
  updateStatus,
  updateLocation,
  toPublicDriver,
  requireExisting,
  assertApproved,
  upsertDocument,
  listDocuments,
  approve,
  reject,
};
