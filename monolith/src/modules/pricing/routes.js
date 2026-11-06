"use strict";

const express = require("express");
const { z } = require("zod");
const { validateQuery } = require("../../middleware/validate");
const service = require("./service");

const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);

const quoteQuerySchema = z.object({
  pickup_lat: latitude,
  pickup_lng: longitude,
  dropoff_lat: latitude,
  dropoff_lng: longitude,
  vehicle_type: z.string().min(1).optional(),
});

const router = express.Router();

router.get("/pricing/quote", validateQuery(quoteQuerySchema), (req, res) => {
  const { pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, vehicle_type } = req.query;
  const result = service.quote({
    pickupLat: pickup_lat,
    pickupLng: pickup_lng,
    dropoffLat: dropoff_lat,
    dropoffLng: dropoff_lng,
    vehicleType: vehicle_type,
  });
  res.status(200).json(result);
});

module.exports = router;
