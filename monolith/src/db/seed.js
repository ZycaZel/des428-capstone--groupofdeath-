// Deterministic seed data, applied fresh on every boot right after migrate(). Riders/drivers get
// real bcrypt hashes (not the same ciphertext each boot, since bcrypt salts randomly — but the
// plaintext passwords below are stable, so the smoke/test suite can always log in with them).
//
// Determinism preserved from the original build: three riders, three drivers, and the trips
// AUTOINCREMENT sequence primed to firstTripId - 1 so the first requested trip is always 7001.
// Enrichment additions: vehicle types, required document catalog, cancellation reasons, one admin,
// and — so the smoke test and UI work out of the box — seeded drivers arrive pre-approved with a
// vehicle class and two approved documents each. No wallet rows are seeded: an empty ledger means
// balance 0, so the reconciliation invariant (last balance_after == SUM(±amount)) holds trivially.
"use strict";

const bcrypt = require("bcryptjs");
const config = require("../config");
const { ZONES } = require("../modules/pricing/zones");

const SEED_PASSWORD = "RideHail-2026!";
const ADMIN_EMAIL = "admin@example.com";

function hash(password) {
  return bcrypt.hashSync(password, config.bcryptRounds);
}

const VEHICLE_TYPES = [
  { slug: "economy", name: "Economy", fareMultiplier: 1.0, maxSeats: 4, sortOrder: 1 },
  { slug: "premium", name: "Premium", fareMultiplier: 1.6, maxSeats: 4, sortOrder: 2 },
  { slug: "xl", name: "XL", fareMultiplier: 2.0, maxSeats: 6, sortOrder: 3 },
];

const DOCUMENTS = [
  { slug: "drivers_license", name: "Driver's License", isRequired: 1 },
  { slug: "vehicle_registration", name: "Vehicle Registration", isRequired: 1 },
];

const CANCELLATION_REASONS = [
  { slug: "changed_mind", label: "Changed my mind", appliesTo: "rider", phase: "before_start" },
  { slug: "driver_too_far", label: "Driver too far away", appliesTo: "rider", phase: "before_start" },
  { slug: "long_wait", label: "Waited too long", appliesTo: "rider", phase: "before_start" },
  { slug: "rider_no_show", label: "Rider did not show up", appliesTo: "driver", phase: "after_start" },
  { slug: "vehicle_issue", label: "Vehicle problem", appliesTo: "driver", phase: "any" },
];

function seed(db) {
  const insertZone = db.prepare("INSERT INTO zones (name, surge_multiplier) VALUES (?, ?)");
  const zoneIdByName = {};
  const insertAllZones = db.transaction(() => {
    for (const zone of ZONES) {
      const info = insertZone.run(zone.name, zone.surgeMultiplier);
      zoneIdByName[zone.name] = info.lastInsertRowid;
    }
  });
  insertAllZones();

  const insertVehicleType = db.prepare(
    "INSERT INTO vehicle_types (slug, name, fare_multiplier, max_seats, sort_order) VALUES (?, ?, ?, ?, ?)"
  );
  const vehicleTypeIdBySlug = {};
  const insertAllVehicleTypes = db.transaction(() => {
    for (const vt of VEHICLE_TYPES) {
      const info = insertVehicleType.run(vt.slug, vt.name, vt.fareMultiplier, vt.maxSeats, vt.sortOrder);
      vehicleTypeIdBySlug[vt.slug] = info.lastInsertRowid;
    }
  });
  insertAllVehicleTypes();

  const insertDocument = db.prepare(
    "INSERT INTO documents (slug, name, is_required) VALUES (?, ?, ?)"
  );
  const documentIdBySlug = {};
  const insertAllDocuments = db.transaction(() => {
    for (const doc of DOCUMENTS) {
      const info = insertDocument.run(doc.slug, doc.name, doc.isRequired);
      documentIdBySlug[doc.slug] = info.lastInsertRowid;
    }
  });
  insertAllDocuments();

  const insertReason = db.prepare(
    "INSERT INTO cancellation_reasons (slug, label, applies_to, phase) VALUES (?, ?, ?, ?)"
  );
  const insertAllReasons = db.transaction(() => {
    for (const r of CANCELLATION_REASONS) {
      insertReason.run(r.slug, r.label, r.appliesTo, r.phase);
    }
  });
  insertAllReasons();

  const insertAdmin = db.prepare(
    "INSERT INTO admins (email, password_hash, name) VALUES (?, ?, ?)"
  );
  insertAdmin.run(ADMIN_EMAIL, hash(SEED_PASSWORD), "Platform Admin");

  const insertRider = db.prepare(
    "INSERT INTO riders (email, password_hash, name, phone) VALUES (?, ?, ?, ?)"
  );
  const insertAddress = db.prepare(
    "INSERT INTO rider_addresses (rider_id, label, address, lat, lng) VALUES (?, ?, ?, ?, ?)"
  );
  const insertDriver = db.prepare(
    `INSERT INTO drivers
       (email, password_hash, name, vehicle_plate, vehicle_model, vehicle_type_id,
        approval_status, status, lat, lng, rating_avg, rating_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertDriverDocument = db.prepare(
    "INSERT INTO driver_documents (driver_id, document_id, reference, status) VALUES (?, ?, ?, 'approved')"
  );
  const primeTripSequence = db.prepare(
    "INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('trips', ?)"
  );

  const seedRidersAndDrivers = db.transaction(() => {
    const riderIds = [
      insertRider.run("nong@example.com", hash(SEED_PASSWORD), "Nong Napat", "+66-81-000-0001")
        .lastInsertRowid,
      insertRider.run("somchai@example.com", hash(SEED_PASSWORD), "Somchai Boon", "+66-81-000-0002")
        .lastInsertRowid,
      insertRider.run("aom@example.com", hash(SEED_PASSWORD), "Aom Piyada", "+66-81-000-0003")
        .lastInsertRowid,
    ];

    insertAddress.run(riderIds[0], "Home", "123 Sukhumvit Soi 21, Bangkok", 13.7367, 100.5626);
    insertAddress.run(riderIds[0], "Work", "Silom Complex, Silom Rd, Bangkok", 13.7278, 100.5341);
    insertAddress.run(riderIds[1], "Home", "88 Sathorn Rd, Bangkok", 13.7192, 100.5296);

    // Seeded drivers are pre-approved with a vehicle class and two approved documents each.
    const driverSeeds = [
      {
        email: "kiat@example.com", name: "Kiat Suriya", plate: "1กข-1234", model: "Toyota Vios",
        vehicleType: "premium", status: "online", lat: 13.7367, lng: 100.5626, avg: 4.8, count: 126,
      },
      {
        email: "preecha@example.com", name: "Preecha Somsak", plate: "2ขค-5678", model: "Honda City",
        vehicleType: "economy", status: "online", lat: 13.7278, lng: 100.5341, avg: 4.6, count: 58,
      },
      {
        email: "wanchai@example.com", name: "Wanchai Direk", plate: "3คง-9012", model: "Toyota Camry",
        vehicleType: "xl", status: "offline", lat: 13.69, lng: 100.75, avg: 4.9, count: 301,
      },
    ];

    for (const d of driverSeeds) {
      const driverId = insertDriver.run(
        d.email, hash(SEED_PASSWORD), d.name, d.plate, d.model,
        vehicleTypeIdBySlug[d.vehicleType], "approved", d.status, d.lat, d.lng, d.avg, d.count
      ).lastInsertRowid;
      insertDriverDocument.run(driverId, documentIdBySlug.drivers_license, `${d.plate}-LICENSE`);
      insertDriverDocument.run(driverId, documentIdBySlug.vehicle_registration, `${d.plate}-REG`);
    }

    // Prime AUTOINCREMENT so the first trip requested against a fresh boot always gets
    // config.firstTripId — a deterministic id, deterministic seed, deterministic docker boot.
    primeTripSequence.run(config.firstTripId - 1);
  });
  seedRidersAndDrivers();

  return { zoneIdByName, vehicleTypeIdBySlug, documentIdBySlug };
}

module.exports = { seed, SEED_PASSWORD, ADMIN_EMAIL };
