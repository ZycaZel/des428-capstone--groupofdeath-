// Two-way reviews. A rider reviews the driver, and the driver reviews the rider — each exactly
// once per trip, only after completion. The review row and a `review.created` outbox event are
// written in one transaction; the per-party aggregate is recomputed LATER by the relay. This is
// the deliberate contrast to trip completion: reputation is eventually consistent, money is not.
"use strict";

const { getDb } = require("../../db");
const repository = require("./repository");
const tripsClient = require("../../clients/trips"); // trips live in the Trips service now
const driversRepository = require("../drivers/repository");
const accountsRepository = require("../accounts/repository");
const { insertEvent } = require("../../db/events");
const { NotFoundError, ForbiddenError, ConflictError } = require("../../middleware/error");

function toPublicRating(row) {
  return {
    id: row.id,
    trip_id: row.trip_id,
    rider_id: row.rider_id,
    driver_id: row.driver_id,
    reviewer_role: row.reviewer_role,
    stars: row.stars,
    comment: row.comment,
    created_at: row.created_at,
  };
}

// Rider -> driver review.
async function rateTrip(tripId, riderId, { stars, comment }, requestId) {
  const trip = await tripsClient.findTrip(tripId, requestId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.rider_id !== riderId) throw new ForbiddenError("you are not the rider on this trip");
  if (trip.status !== "completed") {
    throw new ConflictError("trip must be completed before it can be rated");
  }
  if (repository.findByTripAndRole(tripId, "rider")) {
    throw new ConflictError("trip has already been rated");
  }

  const run = getDb().transaction(() => {
    const ratingId = repository.insertRating({
      tripId,
      riderId,
      driverId: trip.driver_id,
      stars,
      comment,
      reviewerRole: "rider",
    });
    // No inline aggregate update — the relay recomputes drivers.rating_* on review.created.
    insertEvent("review.created", "trip", tripId, {
      subject_role: "driver",
      driver_id: trip.driver_id,
      rider_id: riderId,
      stars,
    });
    return repository.findById(ratingId);
  });

  return toPublicRating(run());
}

// Driver -> rider review.
async function rateTripByDriver(tripId, driverId, { stars, comment }, requestId) {
  const trip = await tripsClient.findTrip(tripId, requestId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.driver_id !== driverId) throw new ForbiddenError("you are not the driver on this trip");
  if (trip.status !== "completed") {
    throw new ConflictError("trip must be completed before it can be rated");
  }
  if (repository.findByTripAndRole(tripId, "driver")) {
    throw new ConflictError("trip has already been rated by the driver");
  }

  const run = getDb().transaction(() => {
    const ratingId = repository.insertRating({
      tripId,
      riderId: trip.rider_id,
      driverId,
      stars,
      comment,
      reviewerRole: "driver",
    });
    insertEvent("review.created", "trip", tripId, {
      subject_role: "rider",
      driver_id: driverId,
      rider_id: trip.rider_id,
      stars,
    });
    return repository.findById(ratingId);
  });

  return toPublicRating(run());
}

function listForDriver(driverId, { page, size }) {
  const driver = driversRepository.findById(driverId);
  if (!driver) throw new NotFoundError(`driver ${driverId} not found`);
  const offset = (page - 1) * size;
  const rows = repository.listForDriver(driverId, { limit: size, offset });
  const total = repository.countForDriver(driverId);
  return { items: rows.map(toPublicRating), total, page, size };
}

function listForRider(riderId, { page, size }) {
  const rider = accountsRepository.findById(riderId);
  if (!rider) throw new NotFoundError(`rider ${riderId} not found`);
  const offset = (page - 1) * size;
  const rows = repository.listForRider(riderId, { limit: size, offset });
  const total = repository.countForRider(riderId);
  return { items: rows.map(toPublicRating), total, page, size };
}

// Area B (BOLA fix): what a stranger may see of someone's reviews. The reputation, yes; the trip,
// the other person and the exact time, no (together they rebuild who rode with whom, and when).
function toPublicReview(r) {
  return { reviewer_role: r.reviewer_role, stars: r.stars, comment: r.comment, reviewed_on: String(r.created_at).slice(0, 10) };
}

module.exports = { rateTrip, rateTripByDriver, listForDriver, listForRider, toPublicRating, toPublicReview };
