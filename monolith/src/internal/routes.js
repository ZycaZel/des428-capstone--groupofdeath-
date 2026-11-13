// Service-to-service endpoints the Trips service calls back into. The monolith still owns
// drivers, payments, the wallet ledger and notifications, so Trips asks for these here.
//
// These are reachable only inside the Docker network: nginx answers 404 for /internal/* from
// outside. (Area B adds real service-to-service tokens.)
//
//   GET  /internal/drivers/:id          approval gate for accept/bid
//   POST /internal/settlements          trip completed: charge rider + credit driver + event (1 tx)
//   POST /internal/trip-cancellations   trip cancelled: refund if charged + event (1 tx)
//   POST /internal/refunds              compensating action: refund only (1 tx)
//   POST /internal/events               put a notification event in our outbox for the relay
"use strict";

const express = require("express");
const { z } = require("zod");
const config = require("../config");
const { getDb } = require("../db");
const { validateBody } = require("../middleware/validate");
const { parseId } = require("../util/parseId");
const { NotFoundError, ConflictError } = require("../middleware/error");
const { insertEvent: insertOutboxEvent } = require("../db/events");
const { withIdempotency } = require("../db/idempotency");
const faults = require("./faults"); // Area D
const driversRepository = require("../modules/drivers/repository");
const paymentsService = require("../modules/payments/service");
const paymentsRepository = require("../modules/payments/repository");
const walletService = require("../modules/wallet/service");

const router = express.Router();

const id = z.number().int().positive();
const settlementSchema = z.object({ trip_id: id, rider_id: id, driver_id: id, fare_cents: z.number().int().positive() });
const refundSchema = z.object({ trip_id: id, rider_id: id });
const cancellationSchema = z.object({
  trip_id: id,
  rider_id: id,
  driver_id: id.nullable().optional(),
  cancelled_by: z.enum(["rider", "driver"]),
});
const eventSchema = z.object({
  type: z.enum(["bid.accepted", "trip.dispatched"]), // only the events Trips is allowed to raise
  aggregate_type: z.literal("trip"),
  aggregate_id: id,
  payload: z.record(z.any()),
});

function driverEarningOf(fareCents) {
  return Math.round(fareCents * (1 - config.platformCommissionPct / 100));
}

// Refund a trip's charge (if any) and credit the rider's wallet. MUST run inside a transaction.
function refundAndCredit(tripId, riderId) {
  const refunded = paymentsService.refundForTrip(tripId);
  if (refunded) {
    walletService.append("rider", riderId, "credit", refunded.amount_cents, "trip_refund", "trip", tripId);
  }
  return refunded;
}

function outboxHas(type, tripId) {
  return Boolean(
    getDb()
      .prepare("SELECT 1 FROM events WHERE type = ? AND aggregate_type = 'trip' AND aggregate_id = ?")
      .get(type, tripId)
  );
}

router.get("/internal/drivers/:id", (req, res) => {
  const driver = driversRepository.findById(parseId(req.params.id, "driver id"));
  if (!driver) throw new NotFoundError("driver not found");
  res.json({
    id: driver.id,
    approval_status: driver.approval_status,
    status: driver.status,
    vehicle_type_id: driver.vehicle_type_id,
  });
});

router.post("/internal/settlements", validateBody(settlementSchema), (req, res) => {
  if (faults.settlementIsDown(res)) return; // Area D fault switch "down": nothing is saved
  const { trip_id: tripId, rider_id: riderId, driver_id: driverId, fare_cents: fareCents } = req.body;
  const driverEarning = driverEarningOf(fareCents);

  // One transaction, exactly as completion was before the split: charge + credit + event.
  // Two guards against charging twice:
  //   1. Area D: an Idempotency-Key (Trips sends "settlement:<tripId>") replays the first answer
  //      exactly, scoped to the calling service (req.caller comes from its Area B service token).
  //   2. Keyed by trip id: a repeat WITHOUT the key finds the existing charge and changes nothing.
  const result = getDb().transaction(() =>
    withIdempotency(req.get("Idempotency-Key"), "POST /internal/settlements", () => {
      const existing = paymentsRepository.findChargedByTripId(tripId);
      if (existing && existing.rider_id === riderId) {
        return { statusCode: 200, body: { payment: paymentsService.toPublicPayment(existing), driver_earning_cents: driverEarning } };
      }
      if (existing) throw new ConflictError(`trip ${tripId} was settled for a different rider`);
      const payment = paymentsService.chargeForTrip({ tripId, riderId, amountCents: fareCents });
      walletService.append("driver", driverId, "credit", driverEarning, "trip_earning", "trip", tripId);
      insertOutboxEvent("trip.completed", "trip", tripId, {
        driver_id: driverId,
        rider_id: riderId,
        driver_earning_cents: driverEarning,
        fare_cents: fareCents,
      });
      return { statusCode: 201, body: { payment: paymentsService.toPublicPayment(payment), driver_earning_cents: driverEarning } };
    }, req.caller || "service")
  ).immediate();

  if (result.replayed === false && result.statusCode === 201) faults.recordWrite(tripId);
  if (result.replayed) res.set("Idempotent-Replayed", "true");
  // Area D fault switches "lost-reply" / "slow-reply" act here, AFTER the write committed.
  faults.reply(req, () => res.status(result.statusCode).json(result.body));
});

router.post("/internal/trip-cancellations", validateBody(cancellationSchema), (req, res) => {
  const { trip_id: tripId, rider_id: riderId, driver_id: driverId, cancelled_by: cancelledBy } = req.body;
  const refunded = getDb().transaction(() => {
    const r = refundAndCredit(tripId, riderId);
    if (!outboxHas("trip.cancelled", tripId)) {
      insertOutboxEvent("trip.cancelled", "trip", tripId, {
        cancelled_by: cancelledBy,
        rider_id: riderId,
        driver_id: driverId ?? null,
        refunded_amount_cents: r ? r.amount_cents : 0,
      });
    }
    return r;
  }).immediate();
  res.json({ refunded_payment: refunded ? paymentsService.toPublicPayment(refunded) : null });
});

router.post("/internal/refunds", validateBody(refundSchema), (req, res) => {
  const refunded = getDb().transaction(() => refundAndCredit(req.body.trip_id, req.body.rider_id)).immediate();
  res.json({ refunded_payment: refunded ? paymentsService.toPublicPayment(refunded) : null });
});

router.post("/internal/events", validateBody(eventSchema), (req, res) => {
  const { type, aggregate_type: aggType, aggregate_id: aggId, payload } = req.body;
  const eventId = getDb().transaction(() => insertOutboxEvent(type, aggType, aggId, payload))();
  res.status(201).json({ id: eventId });
});

router.use(faults.router); // Area D: /internal/faults (only when enabled)

module.exports = router;
