"use strict";

const express = require("express");
const { z } = require("zod");
const { validateQuery } = require("../../middleware/validate");
const { authenticate } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const service = require("./service");

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});

const router = express.Router();

// Any authenticated actor (rider, driver, or admin) reads their own notifications.
router.get("/notifications", authenticate, validateQuery(paginationSchema), (req, res) => {
  const { items, total, unread, page } = service.list(req.auth, req.query);
  res.set("X-Total-Count", String(total));
  res.set("X-Unread-Count", String(unread));
  res.set("X-Page", String(page));
  res.status(200).json(items);
});

router.post("/notifications/:id/read", authenticate, (req, res) => {
  const notification = service.markRead(parseId(req.params.id, "notification id"), req.auth);
  res.status(200).json(notification);
});

module.exports = router;
