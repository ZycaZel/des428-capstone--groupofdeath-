"use strict";

const express = require("express");
const { authenticate } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const asyncHandler = require("../../util/asyncHandler");
const tripsClient = require("../../clients/trips");
const service = require("./service");

const router = express.Router();

// A rider may see their own payment; a driver may see it if they drove that trip (asked of Trips).
router.get("/payments/:id", authenticate, asyncHandler(async (req, res) => {
  const payment = await service.getPayment(
    parseId(req.params.id, "payment id"),
    req.auth,
    (tripId) => tripsClient.findTrip(tripId, req.id)
  );
  res.status(200).json(payment);
}));

module.exports = router;
