// Admin GET pages. The POST actions (login, approve/reject driver, approve/reject withdrawal) are
// defined once in src/modules/admin/routes.js and content-negotiate (JSON for API, 303+flash for
// this UI), so they are NOT redefined here — this file only renders. GET /admin/login is public
// (otherwise the requireActor redirect would loop).
"use strict";

const express = require("express");
const asyncHandler = require("../util/asyncHandler");
const adminService = require("../modules/admin/service");
const { requireActor } = require("./helpers");

const router = express.Router();
const adminOnly = requireActor("admin");

router.get("/admin/login", (_req, res) => {
  res.render("admin_login", { title: "Admin sign in" });
});

router.get("/admin", adminOnly, (req, res) => {
  const pending = adminService.listDriversForReview("pending", { page: 1, size: 50 });
  const approved = adminService.listDriversForReview("approved", { page: 1, size: 1 });
  res.render("admin_dashboard", {
    title: "Admin — driver approvals",
    drivers: pending.items,
    pendingCount: pending.total,
    approvedCount: approved.total,
  });
});

router.get("/admin/all-trips", adminOnly, asyncHandler(async (req, res) => {
  const page = Number(req.query.page) || 1;
  const { items, total } = await adminService.listTrips({ page, size: 50 }, req.id);
  res.render("admin_trips", { title: "All trips", trips: items, total });
}));

router.get("/admin/withdrawals", adminOnly, (req, res) => {
  const pending = adminService.listWithdrawals("pending", { page: 1, size: 100 });
  res.render("admin_withdrawals", { title: "Withdrawals", withdrawals: pending.items });
});

module.exports = router;
