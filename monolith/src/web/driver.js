// Driver-facing pages. Same service calls as the JSON API, PRG redirects, role-gated to drivers.
"use strict";

const express = require("express");
const asyncHandler = require("../util/asyncHandler");
const tripsService = require("../modules/trips/service");
const tripsRepository = require("../modules/trips/repository");
const biddingService = require("../modules/bidding/service");
const biddingRepository = require("../modules/bidding/repository");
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

router.get("/driver/requests", driverOnly, (req, res) => {
  const driver = driversService.getMe(req.auth.sub);
  const { items } = tripsService.listAvailable({ page: 1, size: 50 }, req.query.vehicle_type);
  res.render("driver_requests", { title: "Available work", trips: items, driver });
});

router.post("/driver/trips/:id/accept", driverOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    tripsService.acceptTrip(tripId, req.auth.sub, null, `POST /driver/trips/${tripId}/accept`);
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "success", message: "Trip accepted" });
  } catch (err) {
    return flashRedirect(res, "/driver/requests", { type: "error", message: err.message });
  }
});

router.post("/driver/trips/:id/bid", driverOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    biddingService.placeBid(tripId, req.auth.sub, {
      amount_cents: bahtToCents(req.body.amount),
      note: req.body.note || undefined,
    });
    return flashRedirect(res, "/driver/requests", { type: "success", message: "Bid placed" });
  } catch (err) {
    return flashRedirect(res, "/driver/requests", { type: "error", message: err.message });
  }
});

router.post("/driver/bids/:bidId/withdraw", driverOnly, (req, res) => {
  const bidId = parseId(req.params.bidId, "bid id");
  const bid = biddingRepository.findById(bidId);
  try {
    if (!bid) throw new Error(`bid ${bidId} not found`);
    biddingService.withdrawBid(bid.trip_id, bidId, req.auth.sub);
    return flashRedirect(res, "/driver/requests", { type: "success", message: "Bid withdrawn" });
  } catch (err) {
    return flashRedirect(res, "/driver/requests", { type: "error", message: err.message });
  }
});

router.get("/driver/trips", driverOnly, (req, res) => {
  const page = num(req.query.page) || 1;
  const { items, total } = tripsService.listTrips(req.auth, { page, size: 20 });
  res.render("driver_trips", { title: "My trips", trips: items, total });
});

router.get("/driver/trips/:id", driverOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  const trip = tripsService.getTrip(tripId, req.auth);
  const rated = Boolean(ratingsRepository.findByTripAndRole(tripId, "driver"));
  res.render("driver_trip_detail", {
    title: `Trip #${tripId}`,
    trip,
    rated,
    reasons: tripsRepository.listCancellationReasons("driver"),
  });
});

router.post("/driver/trips/:id/start", driverOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    tripsService.startTrip(tripId, req.auth.sub);
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "success", message: "Trip started" });
  } catch (err) {
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "error", message: err.message });
  }
});

router.post("/driver/trips/:id/complete", driverOnly, asyncHandler(async (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    const result = await tripsService.completeTrip(tripId, req.auth.sub, req.id);
    return flashRedirect(res, `/driver/trips/${tripId}`, {
      type: "success",
      message: `Trip completed — ฿${(result.driver_earning_cents / 100).toFixed(2)} earned`,
    });
  } catch (err) {
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "error", message: err.message });
  }
}));

router.post("/driver/trips/:id/cancel", driverOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    tripsService.driverCancelTrip(tripId, req.auth.sub, req.body.reason_code || null);
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "success", message: "Trip cancelled" });
  } catch (err) {
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "error", message: err.message });
  }
});

router.post("/driver/trips/:id/rate", driverOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    ratingsService.rateTripByDriver(tripId, req.auth.sub, {
      stars: num(req.body.stars),
      comment: req.body.comment || undefined,
    });
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "success", message: "Rider rated" });
  } catch (err) {
    return flashRedirect(res, `/driver/trips/${tripId}`, { type: "error", message: err.message });
  }
});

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
