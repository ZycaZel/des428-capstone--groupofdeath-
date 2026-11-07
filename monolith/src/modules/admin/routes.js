// The /admin JSON API, plus the browser-shared POST actions. GET pages for the admin UI live in
// src/web/admin.js at non-colliding paths (/admin, /admin/all-trips, /admin/withdrawals,
// /admin/login); the POST actions are defined ONCE here and content-negotiate: an API client
// (Authorization: Bearer) gets JSON, the browser (cookie) gets a 303 redirect + flash. One handler,
// one service call, both clients — no duplicated logic and no route collision.
"use strict";

const express = require("express");
const asyncHandler = require("../../util/asyncHandler");
const { z } = require("zod");
const { validateBody, validateQuery } = require("../../middleware/validate");
const { requireAdmin } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const { isApiRequest, wantsJson, setAuthCookie, flashRedirect } = require("../../web/helpers");
const service = require("./service");

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const driverListSchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(50),
});

const tripListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(50),
});

const router = express.Router();

// Login — the one pre-auth endpoint, so it negotiates on body type rather than on Bearer presence.
router.post("/admin/login", validateBody(loginSchema), async (req, res, next) => {
  try {
    const result = await service.login(req.body);
    if (wantsJson(req)) {
      return res.status(200).json({ token: result.token, refresh_token: result.refresh_token, expires_in: result.expires_in });
    }
    setAuthCookie(res, result);
    return flashRedirect(res, "/admin", { type: "success", message: "Signed in as admin" });
  } catch (err) {
    if (wantsJson(req)) return next(err);
    return flashRedirect(res, "/admin/login", { type: "error", message: "Invalid email or password" });
  }
});

// JSON API reads (browser uses the /admin GET pages instead).
router.get("/admin/drivers", requireAdmin, validateQuery(driverListSchema), (req, res) => {
  const { items, total, page } = service.listDriversForReview(req.query.status, req.query);
  res.set("X-Total-Count", String(total));
  res.set("X-Page", String(page));
  res.status(200).json(items);
});

router.get("/admin/trips", requireAdmin, validateQuery(tripListSchema), asyncHandler(async (req, res) => {
  const { items, total, page } = await service.listTrips(req.query, req.id);
  res.set("X-Total-Count", String(total));
  res.set("X-Page", String(page));
  res.status(200).json(items);
}));

function negotiated(action, redirectTo, successMsg) {
  return (req, res, next) => {
    let id;
    try {
      id = parseId(req.params.id, "id");
      const result = action(id, req);
      if (isApiRequest(req)) return res.status(200).json(result);
      return flashRedirect(res, redirectTo, { type: "success", message: successMsg(id) });
    } catch (err) {
      if (isApiRequest(req)) return next(err);
      return flashRedirect(res, redirectTo, { type: "error", message: err.message });
    }
  };
}

router.post(
  "/admin/drivers/:id/approve",
  requireAdmin,
  negotiated(
    (id, req) => service.approveDriver(id, req.auth.sub),
    "/admin",
    (id) => `Approved driver #${id}`
  )
);

router.post(
  "/admin/drivers/:id/reject",
  requireAdmin,
  negotiated(
    (id) => service.rejectDriver(id),
    "/admin",
    (id) => `Rejected driver #${id}`
  )
);

router.post(
  "/admin/withdrawals/:id/approve",
  requireAdmin,
  negotiated(
    (id) => service.approveWithdrawal(id),
    "/admin/withdrawals",
    (id) => `Approved withdrawal #${id}`
  )
);

router.post(
  "/admin/withdrawals/:id/reject",
  requireAdmin,
  negotiated(
    (id) => service.rejectWithdrawal(id),
    "/admin/withdrawals",
    (id) => `Rejected withdrawal #${id} — funds returned`
  )
);

module.exports = router;
