"use strict";

const express = require("express");
const { z } = require("zod");
const { validateBody } = require("../../middleware/validate");
const { requireRider, requireDriver } = require("../../middleware/auth");
const service = require("./service");

const topupSchema = z.object({
  amount_cents: z.coerce.number().int().min(1).max(100_000_00),
});

function idempotencyKeyOf(req) {
  const header = req.headers["idempotency-key"];
  return typeof header === "string" && header.trim() ? header.trim() : null;
}

const router = express.Router();

// Rider wallet.
router.get("/wallet", requireRider, (req, res) => {
  res.status(200).json(service.getWallet("rider", req.auth.sub));
});

router.post("/wallet/topup", requireRider, validateBody(topupSchema), (req, res) => {
  const { statusCode, body } = service.topup(
    "rider",
    req.auth.sub,
    req.body.amount_cents,
    idempotencyKeyOf(req),
    "POST /wallet/topup"
  );
  res.status(statusCode).json(body);
});

// Driver earnings — the same ledger, driver side.
router.get("/drivers/me/earnings", requireDriver, (req, res) => {
  res.status(200).json(service.getWallet("driver", req.auth.sub));
});

module.exports = router;
