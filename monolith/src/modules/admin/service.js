// Admin: the third role. Login mints a JWT with role 'admin'; the rest are read/aggregate views
// the dashboard and the JSON API share. The actual mutations delegate to the owning modules
// (driversService.approve/reject, withdrawalsService.approve/reject) so there is one code path per
// action regardless of whether an API client or the browser triggered it.
"use strict";

const bcrypt = require("bcryptjs");
const repository = require("./repository");
const driversService = require("../drivers/service");
const driversRepository = require("../drivers/repository");
const withdrawalsService = require("../withdrawals/service");
const tripsRepository = require("../trips/repository");
const tripsService = require("../trips/service");
const { signToken } = require("../../middleware/auth");
const { UnauthorizedError } = require("../../middleware/error");

function login({ email, password }) {
  const admin = repository.findByEmail(email);
  if (!admin || !bcrypt.compareSync(password, admin.password_hash)) {
    throw new UnauthorizedError("invalid email or password");
  }
  const token = signToken({ sub: admin.id, role: "admin", email: admin.email });
  return { token, admin: { id: admin.id, email: admin.email, name: admin.name } };
}

// Drivers awaiting (or having had) review, each with their uploaded documents.
function listDriversForReview(status, { page, size }) {
  const offset = (page - 1) * size;
  const drivers = driversRepository.listByApprovalStatus(status, { limit: size, offset });
  const total = driversRepository.countByApprovalStatus(status);
  const items = drivers.map((d) => ({
    ...driversService.toPublicDriver(d),
    documents: driversService.listDocuments(d.id).documents,
  }));
  return { items, total, page, size };
}

function approveDriver(driverId, adminId) {
  return driversService.approve(driverId, adminId);
}

function rejectDriver(driverId) {
  return driversService.reject(driverId);
}

function listTrips({ page, size }) {
  const offset = (page - 1) * size;
  const rows = tripsRepository.listAll({ limit: size, offset });
  const total = tripsRepository.countAll();
  return { items: rows.map(tripsService.toPublicTrip), total, page, size };
}

function listWithdrawals(status, pagination) {
  return withdrawalsService.listByStatus(status, pagination);
}

function approveWithdrawal(withdrawalId) {
  return withdrawalsService.approve(withdrawalId);
}

function rejectWithdrawal(withdrawalId) {
  return withdrawalsService.reject(withdrawalId);
}

module.exports = {
  login,
  listDriversForReview,
  approveDriver,
  rejectDriver,
  listTrips,
  listWithdrawals,
  approveWithdrawal,
  rejectWithdrawal,
};
