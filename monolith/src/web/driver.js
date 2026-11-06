// Driver-facing pages, role-gated to drivers, PRG redirects. Trip and bid pages call the Trips
// service AS the signed-in driver (forwarding their own token); earnings, withdrawals, documents
// and ratings are still in this process.
"use strict";

const express = require("express");
const asyncHandler = require("../util/asyncHandler");
const tripsClient = require("../clients/trips");
const { extractToken } = require("../middleware/auth");
const walletService = require("../modules/wallet/service");
const withdrawalsService = require("../modules/withdrawals/service");
const ratingsService = require("../modules/ratings/service");
const ratingsRepository = require("../modules/ratings/repository");
const driversService = require("../modules/drivers/service");
const driversRepository = require("../modules/drivers/repository");
const { parseId } = require("../util/parseId");
const { requireActor, flashRedirect } = require("./helpers");

const router = express.Router();
const driverOnly = requireActor("driver");

// The Trips service, as the driver who is signed in to this page.
const tripsAs = (req) => tripsClient.asUser(extractToken(req), req.id);

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function bahtToCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

router.get("/driver", driverOnly, (req, res) => {
  const driver = driversService.getMe(req.auth.sub);
  const balanceCents = walletService.balanceOf("driver", req.auth.sub);
  res.render("driver_dashboard", { title: "Driver dashboard", driver, balanceCents });
});

router.post("/driver/status", driverOnly, (req, res) => {
  const status = req.body.status === "online" ? "online" : "offline";
  driversService.updateStatus(req.auth.sub, status);
  return flashRedirect(res, "/driver", { type: "success", message: `You are now ${status}` });
});

router.get("/driver/requests", driverOnly, asyncHandler(async (req, res) => {
  const driver = driversService.getMe(req.auth.sub);
  const trips = await tripsAs(req).listAvailable({ page: 1, size: 50, vehicle_type: req.query.vehicle_type });
  res.render("driver_requests", { title: "Available work", trips, driver });
}));

// Small POST actions share one shape: call Trips, flash the outcome, redirect.
// `back` decides where to go: the trip page, or the list of available work.
function driverAction(path, run, successMessage, back) {
  router.post(path, driverOnly, asyncHandler(async (req, res) => {
    const id = parseId(req.params.id || req.params.bidId, "id");
    try {
      const message = await run(req, id);
      return flashRedirect(res, back.ok(id), { type: "success", message: message || successMessage });
    } catch (err) {
      return flashRedirect(res, back.fail(id), { type: "error", message: err.message });
    }
  }));
}
const toTrip = (id) => `/driver/trips/${id}`;
const toRequests = () => "/driver/requests";

driverAction("/driver/trips/:id/accept", (req, id) => tripsAs(req).acceptTrip(id).then(() => null),
  "Trip accepted", { ok: toTrip, fail: toRequests });

driverAction("/driver/trips/:id/bid", (req, id) => tripsAs(req).placeBid(id, {
  amount_cents: bahtToCents(req.body.amount),
  note: req.body.note || undefined,
}).then(() => null), "Bid placed", { ok: toRequests, fail: toRequests });

driverAction("/driver/bids/:bidId/withdraw", async (req, bidId) => {
  const bid = await tripsClient.findBid(bidId, req.id);
  if (!bid) throw new Error(`bid ${bidId} not found`);
  await tripsAs(req).withdrawBid(bid.trip_id, bidId);
  return null;
}, "Bid withdrawn", { ok: toRequests, fail: toRequests });

router.get("/driver/trips", driverOnly, asyncHandler(async (req, res) => {
  const page = num(req.query.page) || 1;
  const { items, total } = await tripsAs(req).listTrips({ page, size: 20 });
  res.render("driver_trips", { title: "My trips", trips: items, total });
}));

router.get("/driver/trips/:id", driverOnly, asyncHandler(async (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  const [trip, reasons] = await Promise.all([
    tripsAs(req).getTrip(tripId),
    tripsClient.cancellationReasons("driver", req.id),
  ]);
  const rated = Boolean(ratingsRepository.findByTripAndRole(tripId, "driver"));
  res.render("driver_trip_detail", { title: `Trip #${tripId}`, trip, rated, reasons });
}));

driverAction("/driver/trips/:id/start", (req, id) => tripsAs(req).startTrip(id).then(() => null),
  "Trip started", { ok: toTrip, fail: toTrip });

driverAction("/driver/trips/:id/complete", async (req, id) => {
  const result = await tripsAs(req).completeTrip(id);
  return `Trip completed — ฿${(result.driver_earning_cents / 100).toFixed(2)} earned`;
}, "Trip completed", { ok: toTrip, fail: toTrip });

driverAction("/driver/trips/:id/cancel", (req, id) => tripsAs(req).driverCancelTrip(id, req.body.reason_code || null).then(() => null),
  "Trip cancelled", { ok: toTrip, fail: toTrip });

driverAction("/driver/trips/:id/rate", (req, id) => ratingsService.rateTripByDriver(id, req.auth.sub, {
  stars: num(req.body.stars),
  comment: req.body.comment || undefined,
}, req.id).then(() => null), "Rider rated", { ok: toTrip, fail: toTrip });

router.get("/driver/documents", driverOnly, (req, res) => {
  const { approval_status, documents } = driversService.listDocuments(req.auth.sub);
  const uploadedBySlug = new Map(documents.map((d) => [d.document_slug, d]));
  const catalog = driversRepository.listDocumentCatalog().map((doc) => ({
    slug: doc.slug,
    name: doc.name,
    is_required: doc.is_required === 1,
    uploaded: uploadedBySlug.get(doc.slug) || null,
  }));
  res.render("driver_documents", { title: "My documents", approvalStatus: approval_status, catalog });
});

router.post("/driver/documents", driverOnly, (req, res) => {
  try {
    driversService.upsertDocument(req.auth.sub, {
      document_slug: req.body.document_slug,
      reference: req.body.reference,
    });
    return flashRedirect(res, "/driver/documents", { type: "success", message: "Document uploaded" });
  } catch (err) {
    return flashRedirect(res, "/driver/documents", { type: "error", message: err.message });
  }
});

router.get("/driver/earnings", driverOnly, (req, res) => {
  const wallet = walletService.getWallet("driver", req.auth.sub);
  const { items: withdrawals } = withdrawalsService.listForDriver(req.auth.sub, { page: 1, size: 50 });
  res.render("driver_earnings", { title: "Earnings", wallet, withdrawals });
});

router.post("/driver/withdrawals", driverOnly, (req, res) => {
  const amountCents = bahtToCents(req.body.amount);
  if (!amountCents || amountCents <= 0) {
    return flashRedirect(res, "/driver/earnings", { type: "error", message: "Enter a positive amount" });
  }
  try {
    withdrawalsService.requestWithdrawal(req.auth.sub, amountCents);
    return flashRedirect(res, "/driver/earnings", { type: "success", message: "Withdrawal requested" });
  } catch (err) {
    return flashRedirect(res, "/driver/earnings", { type: "error", message: err.message });
  }
});

module.exports = router;
