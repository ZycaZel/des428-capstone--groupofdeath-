"use strict";

const { resolveActor } = require("../../middleware/auth"); // Area B: who is asking

const asyncHandler = require("../../util/asyncHandler");

const express = require("express");
const { z } = require("zod");
const { validateBody, validateQuery } = require("../../middleware/validate");
const { requireDriver } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const service = require("./service");
const ratingsService = require("../ratings/service");

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, "password must be at least 8 characters"),
  name: z.string().min(1),
  vehicle_plate: z.string().min(1),
  vehicle_model: z.string().min(1),
  vehicle_type: z.string().min(1).optional(), // slug; defaults to economy in the service
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const documentSchema = z.object({
  document_slug: z.string().min(1),
  reference: z.string().min(1),
});

const statusSchema = z.object({
  status: z.enum(["online", "offline"]),
});

const locationSchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});

const router = express.Router();

router.post("/drivers", validateBody(registerSchema), asyncHandler(async (req, res) => {
  const driver = await service.register(req.body);
  res.status(201).location(`/drivers/${driver.id}`).json(driver);
}));

router.post("/drivers/login", validateBody(loginSchema), asyncHandler(async (req, res) => {
  res.status(200).json(await service.login(req.body));
}));

router.get("/drivers/me", requireDriver, (req, res) => {
  res.status(200).json(service.getMe(req.auth.sub));
});

router.patch("/drivers/me/status", requireDriver, validateBody(statusSchema), (req, res) => {
  const driver = service.updateStatus(req.auth.sub, req.body.status);
  res.status(200).json(driver);
});

router.patch("/drivers/me/location", requireDriver, validateBody(locationSchema), (req, res) => {
  const driver = service.updateLocation(req.auth.sub, req.body.lat, req.body.lng);
  res.status(200).json(driver);
});

// Onboarding: a driver uploads (simulated) documents; an admin later approves them.
router.post("/drivers/me/documents", requireDriver, validateBody(documentSchema), (req, res) => {
  const result = service.upsertDocument(req.auth.sub, req.body);
  res.status(201).json(result);
});

router.get("/drivers/me/documents", requireDriver, (req, res) => {
  res.status(200).json(service.listDocuments(req.auth.sub));
});

// Area B (BOLA fix): the reputation stays public, but only the driver themself sees which trips and
// which people the reviews came from. Before, anyone, even without a login, could walk the ids and
// read every review's trip_id, rider_id, driver_id and exact time.
router.get("/drivers/:id/ratings", validateQuery(paginationSchema), asyncHandler(async (req, res) => {
  const driverId = parseId(req.params.id, "driver id");
  const { items, total, page } = ratingsService.listForDriver(driverId, req.query);
  const { actor } = await resolveActor(req, res);
  const isOwner = Boolean(actor) && actor.role === "driver" && actor.sub === driverId;
  res.set("X-Total-Count", String(total));
  res.set("X-Page", String(page));
  res.status(200).json(isOwner ? items : items.map(ratingsService.toPublicReview));
}));

module.exports = router;
