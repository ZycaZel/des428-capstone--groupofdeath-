"use strict";

const { resolveActor } = require("../../middleware/auth"); // Area B: who is asking

const keycloak = require("../../clients/keycloak");
const { UnauthorizedError: RefreshRefused } = require("../../middleware/error");

const asyncHandler = require("../../util/asyncHandler");

const express = require("express");
const { z } = require("zod");
const { validateBody, validateQuery } = require("../../middleware/validate");
const { requireRider } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const service = require("./service");
const ratingsService = require("../ratings/service");

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, "password must be at least 8 characters"),
  name: z.string().min(1),
  phone: z.string().min(1).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const addressSchema = z.object({
  label: z.string().min(1),
  address: z.string().min(1),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});

const router = express.Router();

router.post("/riders", validateBody(registerSchema), asyncHandler(async (req, res) => {
  const rider = await service.register(req.body);
  res.status(201).location(`/riders/${rider.id}`).json(rider);
}));

router.post("/riders/login", validateBody(loginSchema), asyncHandler(async (req, res) => {
  const result = await service.login(req.body);
  res.status(200).json(result);
}));

// Area B: API and mobile clients trade their refresh token for a new access token, without the password.
router.post("/auth/refresh", asyncHandler(async (req, res) => {
  const refreshToken = req.body ? req.body.refresh_token : undefined;
  if (typeof refreshToken !== "string" || refreshToken.length === 0) throw new RefreshRefused("refresh_token required");
  res.status(200).json(await keycloak.refreshGrant(refreshToken));
}));

router.get("/riders/me", requireRider, (req, res) => {
  res.status(200).json(service.getMe(req.auth.sub));
});

router.get("/riders/me/addresses", requireRider, (req, res) => {
  res.status(200).json(service.listAddresses(req.auth.sub));
});

router.post("/riders/me/addresses", requireRider, validateBody(addressSchema), (req, res) => {
  const created = service.addAddress(req.auth.sub, req.body);
  res.status(201).location(`/riders/me/addresses/${created.id}`).json(created);
});

// Public rider reputation — the mirror of GET /drivers/:id/ratings. Lists the driver->rider
// reviews and the rider's aggregate.
// Area B (BOLA fix): the reputation stays public, but only the rider themself sees which trips and
// which people the reviews came from. Before, anyone, even without a login, could walk the ids and
// read every review's trip_id, rider_id, driver_id and exact time.
router.get("/riders/:id/ratings", validateQuery(paginationSchema), asyncHandler(async (req, res) => {
  const riderId = parseId(req.params.id, "rider id");
  const { items, total, page } = ratingsService.listForRider(riderId, req.query);
  const { actor } = await resolveActor(req, res);
  const isOwner = Boolean(actor) && actor.role === "rider" && actor.sub === riderId;
  res.set("X-Total-Count", String(total));
  res.set("X-Page", String(page));
  res.status(200).json(isOwner ? items : items.map(ratingsService.toPublicReview));
}));

module.exports = router;
