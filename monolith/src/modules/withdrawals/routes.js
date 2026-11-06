"use strict";

const express = require("express");
const { z } = require("zod");
const { validateBody, validateQuery } = require("../../middleware/validate");
const { requireDriver } = require("../../middleware/auth");
const service = require("./service");

const withdrawalSchema = z.object({
  amount_cents: z.coerce.number().int().min(1),
});

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});

const router = express.Router();

router.post("/drivers/me/withdrawals", requireDriver, validateBody(withdrawalSchema), (req, res) => {
  const withdrawal = service.requestWithdrawal(req.auth.sub, req.body.amount_cents);
  res.status(201).json(withdrawal);
});

router.get("/drivers/me/withdrawals", requireDriver, validateQuery(paginationSchema), (req, res) => {
  const { items, total, page } = service.listForDriver(req.auth.sub, req.query);
  res.set("X-Total-Count", String(total));
  res.set("X-Page", String(page));
  res.status(200).json(items);
});

module.exports = router;
