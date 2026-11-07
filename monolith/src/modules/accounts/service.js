// Business logic: registration, login, profile, saved addresses. Password hashing (bcryptjs,
// synchronous) and JWT issuance (shared middleware/auth) live at this layer, not in routes.
"use strict";

const bcrypt = require("bcryptjs");
const config = require("../../config");
const repository = require("./repository");
const keycloak = require("../../clients/keycloak"); // Area B: sessions come from Keycloak
const { ConflictError, UnauthorizedError, NotFoundError } = require("../../middleware/error");

function toPublicRider(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    phone: row.phone,
    rating_avg: row.rating_avg,
    rating_count: row.rating_count,
    created_at: row.created_at,
  };
}

function toPublicAddress(row) {
  return {
    id: row.id,
    rider_id: row.rider_id,
    label: row.label,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
  };
}

async function register({ email, password, name, phone }) {
  if (repository.findByEmail(email)) {
    throw new ConflictError(`email ${email} is already registered`);
  }
  const passwordHash = bcrypt.hashSync(password, config.bcryptRounds);
  const id = repository.insertRider({ email, passwordHash, name, phone });
  // Area B: the same person also needs a Keycloak account, or they could never sign in. If Keycloak
  // refuses, undo the local insert (compensating action) so no half-made account is left behind.
  try {
    await keycloak.upsertUser({ email, password, name, rideId: id, role: "rider" });
  } catch (err) {
    repository.deleteById(id);
    throw err;
  }
  return toPublicRider(repository.findById(id));
}

async function login({ email, password }) {
  const rider = repository.findByEmail(email);
  if (!rider || !bcrypt.compareSync(password, rider.password_hash)) {
    throw new UnauthorizedError("invalid email or password");
  }
  // Area B: the session comes from Keycloak (RS256, 5-minute access token + refresh token).
  return keycloak.passwordGrant(email, password);
}

function getMe(riderId) {
  const rider = repository.findById(riderId);
  if (!rider) throw new NotFoundError("rider not found");
  return toPublicRider(rider);
}

function addAddress(riderId, { label, address, lat, lng }) {
  const id = repository.insertAddress(riderId, { label, address, lat, lng });
  return toPublicAddress(repository.findAddressById(id));
}

function listAddresses(riderId) {
  return repository.listAddresses(riderId).map(toPublicAddress);
}

module.exports = { register, login, getMe, addAddress, listAddresses, toPublicRider };
