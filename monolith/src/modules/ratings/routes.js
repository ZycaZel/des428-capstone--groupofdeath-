// Rating a trip stays in the monolith (ratings feed the rider/driver reputation it owns), even
// though the paths sit under /trips/:id. nginx sends exactly these two paths here; every other
// /trips path goes to the Trips service. The trip itself is fetched from Trips to check it.
"use strict";

const express = require("express");
const { z } = require("zod");
const { validateBody } = require("../../middleware/validate");
const { requireRider, requireDriver } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const asyncHandler = require("../../util/asyncHandler");
const service = require("./service");

const ratingSchema = z.object({
  stars: z.coerce.number().int().min(1).max(5),
  comment: z.string().max(1000).optional(),
});

const router = express.Router();

router.post("/trips/:id/rating", requireRider, validateBody(ratingSchema), asyncHandler(async (req, res) => {
  const rating = await service.rateTrip(parseId(req.params.id, "trip id"), req.auth.sub, req.body, req.id);
  res.status(200).json(rating);
}));

router.post("/trips/:id/driver-rating", requireDriver, validateBody(ratingSchema), asyncHandler(async (req, res) => {
  const rating = await service.rateTripByDriver(parseId(req.params.id, "trip id"), req.auth.sub, req.body, req.id);
  res.status(200).json(rating);
}));

module.exports = router;
