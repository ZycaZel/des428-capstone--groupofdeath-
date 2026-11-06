// Rider-facing pages. Every handler calls the same service functions as the JSON API; the router
// only translates form fields <-> service inputs and does PRG redirects. The shared notifications
// page (any actor) lives here too, at /web/notifications to avoid colliding with the JSON API's
// GET /notifications.
"use strict";

const express = require("express");
const asyncHandler = require("../util/asyncHandler");
const tripsService = require("../modules/trips/service");
const tripsRepository = require("../modules/trips/repository");
const biddingService = require("../modules/bidding/service");
const walletService = require("../modules/wallet/service");
const ratingsService = require("../modules/ratings/service");
const ratingsRepository = require("../modules/ratings/repository");
const vehiclesService = require("../modules/vehicles/service");
const notificationsService = require("../modules/notifications/service");
const { parseId } = require("../util/parseId");
const { requireActor, requireAnyActor, flashRedirect } = require("./helpers");

const router = express.Router();
const riderOnly = requireActor("rider");

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function bahtToCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

// Home / request-a-ride.
router.get("/", (_req, res) => {
  res.render("home", { title: "Bangkok Ride", vehicleTypes: vehiclesService.list() });
});

router.post("/web/trips", riderOnly, asyncHandler(async (req, res) => {
  const input = {
    pickup_addr: req.body.pickup_addr,
    pickup_lat: num(req.body.pickup_lat),
    pickup_lng: num(req.body.pickup_lng),
    dropoff_addr: req.body.dropoff_addr,
    dropoff_lat: num(req.body.dropoff_lat),
    dropoff_lng: num(req.body.dropoff_lng),
    vehicle_type: req.body.vehicle_type || undefined,
  };
  if (req.body.ride_type === "bidding") {
    input.ride_type = "bidding";
    input.max_fare_cents = bahtToCents(req.body.max_fare);
  }
  if (req.body.scheduled_at) {
    input.scheduled_at = req.body.scheduled_at;
  }
  try {
    const { body } = await tripsService.requestTrip(req.auth.sub, input, null, "POST /web/trips", req.id);
    return flashRedirect(res, `/my/trips/${body.id}`, {
      type: "success",
      message: `Trip #${body.id} created (${body.status})`,
    });
  } catch (err) {
    return flashRedirect(res, "/", { type: "error", message: err.message });
  }
}));

router.get("/my/trips", riderOnly, (req, res) => {
  const page = num(req.query.page) || 1;
  const { items, total } = tripsService.listTrips(req.auth, { page, size: 20 });
  res.render("my_trips", { title: "My trips", trips: items, total });
});

router.get("/my/trips/:id", riderOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  const trip = tripsService.getTrip(tripId, req.auth);
  const bids = trip.ride_type === "bidding" ? biddingService.listBidsForTrip(tripId, req.auth.sub) : [];
  const rated = Boolean(ratingsRepository.findByTripAndRole(tripId, "rider"));
  const vehicleType = vehiclesService.getById(trip.vehicle_type_id);
  res.render("trip_detail", {
    title: `Trip #${tripId}`,
    trip,
    bids,
    rated,
    vehicleType,
    reasons: tripsRepository.listCancellationReasons("rider"),
  });
});

router.post("/my/trips/:id/accept-bid", riderOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    biddingService.acceptBid(tripId, parseId(req.body.bidId, "bid id"), req.auth.sub);
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "success", message: "Bid accepted" });
  } catch (err) {
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "error", message: err.message });
  }
});

router.post("/my/trips/:id/cancel", riderOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    tripsService.cancelTrip(tripId, req.auth.sub, req.body.reason_code || null);
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "success", message: "Trip cancelled" });
  } catch (err) {
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "error", message: err.message });
  }
});

router.post("/my/trips/:id/dispatch", riderOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    tripsService.dispatchTrip(tripId, req.auth.sub);
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "success", message: "Trip dispatched" });
  } catch (err) {
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "error", message: err.message });
  }
});

router.post("/my/trips/:id/rate", riderOnly, (req, res) => {
  const tripId = parseId(req.params.id, "trip id");
  try {
    ratingsService.rateTrip(tripId, req.auth.sub, {
      stars: num(req.body.stars),
      comment: req.body.comment || undefined,
    });
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "success", message: "Thanks for rating" });
  } catch (err) {
    return flashRedirect(res, `/my/trips/${tripId}`, { type: "error", message: err.message });
  }
});

router.get("/my/wallet", riderOnly, (req, res) => {
  const wallet = walletService.getWallet("rider", req.auth.sub);
  res.render("wallet", { title: "My wallet", wallet });
});

router.post("/my/wallet/topup", riderOnly, (req, res) => {
  const amountCents = bahtToCents(req.body.amount);
  if (!amountCents || amountCents <= 0) {
    return flashRedirect(res, "/my/wallet", { type: "error", message: "Enter a positive amount" });
  }
  try {
    walletService.topup("rider", req.auth.sub, amountCents, null, "POST /my/wallet/topup");
    return flashRedirect(res, "/my/wallet", { type: "success", message: "Wallet topped up" });
  } catch (err) {
    return flashRedirect(res, "/my/wallet", { type: "error", message: err.message });
  }
});

// ---- Shared notifications page (any actor) ----
router.get("/web/notifications", requireAnyActor, (req, res) => {
  const page = num(req.query.page) || 1;
  const { items, unread } = notificationsService.list(req.auth, { page, size: 30 });
  res.render("notifications", { title: "Notifications", notifications: items, unread });
});

router.post("/web/notifications/:id/read", requireAnyActor, (req, res) => {
  try {
    notificationsService.markRead(parseId(req.params.id, "notification id"), req.auth);
  } catch {
    /* ignore — marking read is best-effort from the UI */
  }
  return flashRedirect(res, "/web/notifications", null);
});

module.exports = router;
