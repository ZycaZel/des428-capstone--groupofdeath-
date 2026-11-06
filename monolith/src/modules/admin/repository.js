// SQL only — the admins table (seeded, never registerable).
"use strict";

const { getDb } = require("../../db");

function findByEmail(email) {
  return getDb().prepare("SELECT * FROM admins WHERE email = ?").get(email);
}

function findById(id) {
  return getDb().prepare("SELECT * FROM admins WHERE id = ?").get(id);
}

module.exports = { findByEmail, findById };
