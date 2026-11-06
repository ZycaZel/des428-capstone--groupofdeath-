"use strict";

const express = require("express");
const { z } = require("zod");
const { validateBody, validateQuery } = require("../../middleware/validate");
const { authenticate, requireRider, requireDriver } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const asyncHandler = require("../../util/asyncHandler");
const service = require("./service");
const ratingsService = require("../ratings/service");

const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);

const requestTripSchema = z.object({
  pickup_addr: z.string().min(1),
  pickup_lat: latitude,
  pickup_lng: longitude,
  dropoff_addr: z.string().min(1),
  dropoff_lat: latitude,
  dropoff_lng: longitude,
  // Enrichment (all optional so the original request body still validates unchanged).
  vehicle_type: z.string().min(1).optional(),
  ride_type: z.enum(["instant", "bidding"]).optional(),
  max_fare_cents: z.coerce.number().int().min(1).optional(),
  scheduled_at: z.string().min(1).optional(),
});

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});

const availableQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
  vehicle_type: z.string().min(1).optional(),
});

const ratingSchema = z.object({
  stars: z.coerce.number().int().min(1).max(5),
  comment: z.string().max(1000).optional(),
});

function idempotencyKeyOf(req) {
  const header = req.headers["idempotency-key"];
  return typeof header === "string" && header.trim() ? header.trim() : null;
}

function reasonCodeOf(req) {
  // Tolerant read: the endpoint works with no body at all (unchanged behavior), a JSON body, or a
  // urlencoded form body from the UI.
  return req.body && typeof req.body.reason_code === "string" && req.body.reason_code.trim()
    ? req.body.reason_code.trim()
    : null;
}

function setPaginationHeaders(res, { total, page }) {
  res.set("X-Total-Count", String(total));
  res.set("X-Page", String(page));
}

const router = express.Router();

router.post("/trips", requireRider, validateBody(requestTripSchema), asyncHandler(async (req, res) => {
  const { statusCode, body } = await service.requestTrip(
    req.auth.sub,
    req.body,
    idempotencyKeyOf(req),
    "POST /trips",
    req.id
  );
  res.status(statusCode).location(`/trips/${body.id}`).json(body);
}));

router.get("/trips", authenticate, validateQuery(paginationSchema), (req, res) => {
  const { items, total, page } = service.listTrips(req.auth, req.query);
  setPaginationHeaders(res, { total, page });
  res.status(200).json(items);
});

// Registered before /trips/:id so "available" is never parsed as an id.
router.get("/trips/available", requireDriver, validateQuery(availableQuerySchema), (req, res) => {
  const { items, page } = service.listAvailable(req.query, req.query.vehicle_type);
  res.set("X-Page", String(page));
  res.status(200).json(items);
});

router.get("/trips/:id", authenticate, (req, res) => {
  const trip = service.getTrip(parseId(req.params.id, "trip id"), req.auth);
  res.status(200).json(trip);
});

router.post("/trips/:id/accept", requireDriver, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  const { statusCode, body } = service.acceptTrip(
    tripId,
    req.auth.sub,
    idempotencyKeyOf(req),
    `POST /trips/${tripId}/accept`
  );
  res.status(statusCode).json(body);
});

router.post("/trips/:id/dispatch", requireRider, (req, res) => {
  const trip = service.dispatchTrip(parseId(req.params.id, "trip id"), req.auth.sub);
  res.status(200).json(trip);
});

router.post("/trips/:id/start", requireDriver, (req, res) => {
  const trip = service.startTrip(parseId(req.params.id, "trip id"), req.auth.sub);
  res.status(200).json(trip);
});

router.post("/trips/:id/complete", requireDriver, asyncHandler(async (req, res) => {
  const result = await service.completeTrip(parseId(req.params.id, "trip id"), req.auth.sub, req.id);
  res.status(200).json(result);
}));

router.post("/trips/:id/cancel", requireRider, (req, res) => {
  const result = service.cancelTrip(parseId(req.params.id, "trip id"), req.auth.sub, reasonCodeOf(req));
  res.status(200).json(result);
});

router.post("/trips/:id/driver-cancel", requireDriver, (req, res) => {
  const result = service.driverCancelTrip(
    parseId(req.params.id, "trip id"),
    req.auth.sub,
    reasonCodeOf(req)
  );
  res.status(200).json(result);
});

router.post("/trips/:id/rating", requireRider, validateBody(ratingSchema), (req, res) => {
  const rating = ratingsService.rateTrip(parseId(req.params.id, "trip id"), req.auth.sub, req.body);
  res.status(200).json(rating);
});

router.post("/trips/:id/driver-rating", requireDriver, validateBody(ratingSchema), (req, res) => {
  const rating = ratingsService.rateTripByDriver(
    parseId(req.params.id, "trip id"),
    req.auth.sub,
    req.body
  );
  res.status(200).json(rating);
});

module.exports = router;
