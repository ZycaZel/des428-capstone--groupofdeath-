// SQL only. Vehicle types are a tiny, read-heavy catalog.
"use strict";

const { getDb } = require("../../db");

function listAll() {
  return getDb().prepare("SELECT * FROM vehicle_types ORDER BY sort_order, id").all();
}

function findBySlug(slug) {
  return getDb().prepare("SELECT * FROM vehicle_types WHERE slug = ?").get(slug);
}

function findById(id) {
  return getDb().prepare("SELECT * FROM vehicle_types WHERE id = ?").get(id);
}

module.exports = { listAll, findBySlug, findById };
