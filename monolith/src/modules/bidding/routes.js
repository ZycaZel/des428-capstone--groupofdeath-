"use strict";

const express = require("express");
const { z } = require("zod");
const { validateBody, validateQuery } = require("../../middleware/validate");
const { requireRider, requireDriver } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const service = require("./service");

const bidSchema = z.object({
  amount_cents: z.coerce.number().int().min(1),
  note: z.string().max(500).optional(),
});

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});

const router = express.Router();

// Driver's own bids — registered before /trips/:id/bids paths to avoid ambiguity (different base).
router.get("/drivers/me/bids", requireDriver, validateQuery(paginationSchema), (req, res) => {
  const { items, total, page } = service.listForDriver(req.auth.sub, req.query);
  res.set("X-Total-Count", String(total));
  res.set("X-Page", String(page));
  res.status(200).json(items);
});

router.post("/trips/:id/bids", requireDriver, validateBody(bidSchema), (req, res) => {
  const bid = service.placeBid(parseId(req.params.id, "trip id"), req.auth.sub, req.body);
  res.status(201).json(bid);
});

router.get("/trips/:id/bids", requireRider, (req, res) => {
  const bids = service.listBidsForTrip(parseId(req.params.id, "trip id"), req.auth.sub);
  res.status(200).json(bids);
});

router.post("/trips/:id/bids/:bidId/accept", requireRider, (req, res) => {
  const result = service.acceptBid(
    parseId(req.params.id, "trip id"),
    parseId(req.params.bidId, "bid id"),
    req.auth.sub
  );
  res.status(200).json(result);
});

router.post("/trips/:id/bids/:bidId/withdraw", requireDriver, (req, res) => {
  const bid = service.withdrawBid(
    parseId(req.params.id, "trip id"),
    parseId(req.params.bidId, "bid id"),
    req.auth.sub
  );
  res.status(200).json(bid);
});

module.exports = router;
