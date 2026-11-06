// The relay's per-event handlers. Each runs INSIDE the relay's claim transaction (see index.js),
// so a handler's writes (aggregate recompute, notifications) commit together with the event being
// marked processed — if a handler throws, the claim rolls back and the event is retried. Handlers
// are therefore effectively at-least-once; keeping them idempotent (recompute-from-scratch, not
// increment) makes a retry harmless.
"use strict";

const ratingsRepository = require("../modules/ratings/repository");
const driversRepository = require("../modules/drivers/repository");
const accountsRepository = require("../modules/accounts/repository");
const notificationsService = require("../modules/notifications/service");

function money(cents) {
  return `฿${(cents / 100).toFixed(2)}`;
}

function onReviewCreated(payload) {
  if (payload.subject_role === "driver") {
    // Recompute the driver's reputation from the rows that reviewed THEM. Eventually consistent —
    // this is the deliberate contrast to the transactionally-consistent trip completion.
    const agg = ratingsRepository.aggregateForDriver(payload.driver_id);
    driversRepository.updateRatingAggregate(payload.driver_id, agg.avg, agg.count);
    notificationsService.notify({
      recipientRole: "driver",
      recipientId: payload.driver_id,
      type: "review.received",
      title: "New rating received",
      body: `A rider rated you ${payload.stars}★. Your average is now ${agg.avg.toFixed(2)} over ${agg.count} ratings.`,
      tripId: null,
    });
  } else {
    const agg = ratingsRepository.aggregateForRider(payload.rider_id);
    accountsRepository.updateRatingAggregate(payload.rider_id, agg.avg, agg.count);
    notificationsService.notify({
      recipientRole: "rider",
      recipientId: payload.rider_id,
      type: "review.received",
      title: "New rating received",
      body: `A driver rated you ${payload.stars}★. Your average is now ${agg.avg.toFixed(2)} over ${agg.count} ratings.`,
      tripId: null,
    });
  }
}

function onBidAccepted(aggregateId, payload) {
  notificationsService.notify({
    recipientRole: "driver",
    recipientId: payload.winner_driver_id,
    type: "bid.won",
    title: "Your bid was accepted",
    body: `You won trip #${aggregateId} at ${money(payload.amount_cents)}.`,
    tripId: aggregateId,
  });
  for (const loserId of payload.loser_driver_ids || []) {
    notificationsService.notify({
      recipientRole: "driver",
      recipientId: loserId,
      type: "bid.lost",
      title: "Bid not selected",
      body: `The rider chose another driver for trip #${aggregateId}.`,
      tripId: aggregateId,
    });
  }
}

function onTripCompleted(aggregateId, payload) {
  notificationsService.notify({
    recipientRole: "driver",
    recipientId: payload.driver_id,
    type: "trip.paid",
    title: "You were paid",
    body: `Trip #${aggregateId} completed. ${money(payload.driver_earning_cents)} credited to your earnings.`,
    tripId: aggregateId,
  });
}

function onTripDispatched(aggregateId, payload) {
  notificationsService.notify({
    recipientRole: "rider",
    recipientId: payload.rider_id,
    type: "trip.dispatched",
    title: "Scheduled ride dispatched",
    body: `Your scheduled trip #${aggregateId} is now looking for a driver.`,
    tripId: aggregateId,
  });
}

function onTripCancelled(aggregateId, payload) {
  // Notify the party who did NOT cancel.
  if (payload.cancelled_by === "rider" && payload.driver_id) {
    notificationsService.notify({
      recipientRole: "driver",
      recipientId: payload.driver_id,
      type: "trip.cancelled",
      title: "Trip cancelled by rider",
      body: `Trip #${aggregateId} was cancelled by the rider.`,
      tripId: aggregateId,
    });
  } else if (payload.cancelled_by === "driver") {
    notificationsService.notify({
      recipientRole: "rider",
      recipientId: payload.rider_id,
      type: "trip.cancelled",
      title: "Trip cancelled by driver",
      body:
        payload.refunded_amount_cents > 0
          ? `Trip #${aggregateId} was cancelled by the driver. ${money(payload.refunded_amount_cents)} refunded to your wallet.`
          : `Trip #${aggregateId} was cancelled by the driver.`,
      tripId: aggregateId,
    });
  }
}

function onWithdrawalDecided(aggregateId, type, payload) {
  const approved = type === "withdrawal.approved";
  notificationsService.notify({
    recipientRole: "driver",
    recipientId: payload.driver_id,
    type,
    title: approved ? "Withdrawal approved" : "Withdrawal rejected",
    body: approved
      ? `Your withdrawal of ${money(payload.amount_cents)} was approved.`
      : `Your withdrawal of ${money(payload.amount_cents)} was rejected and returned to your balance.`,
    tripId: null,
  });
}

// Single entry point. Returns silently for unknown types (forward-compatible).
function dispatchEvent(event) {
  const payload = JSON.parse(event.payload_json);
  switch (event.type) {
    case "review.created":
      return onReviewCreated(payload);
    case "bid.accepted":
      return onBidAccepted(event.aggregate_id, payload);
    case "trip.completed":
      return onTripCompleted(event.aggregate_id, payload);
    case "trip.dispatched":
      return onTripDispatched(event.aggregate_id, payload);
    case "trip.cancelled":
      return onTripCancelled(event.aggregate_id, payload);
    case "withdrawal.approved":
    case "withdrawal.rejected":
      return onWithdrawalDecided(event.aggregate_id, event.type, payload);
    default:
      return undefined; // withdrawal.requested and others need no fan-out
  }
}

module.exports = { dispatchEvent };
