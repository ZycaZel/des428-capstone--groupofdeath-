// Bidding reuses the trips aggregate: a bid-for-ride is a trip with ride_type='bidding' that
// starts in the 'bidding' status; accepting a bid flips it to the normal 'matched' state and it
// re-joins the existing matched -> enroute -> completed lifecycle. No parallel table.
//
// acceptBid is the second single-winner race in the system (the withdrawal hold is the third),
// mirroring eDemand's bid-accept, scoped to trips:
//   (i)  claim the trip  — exactly one accept flips bidding -> matched
//   (ii) claim the bid   — lost to a withdraw / another accept => 0 rows
// Two accepts on different bids => step (i) yields exactly one winner. Accept-vs-withdraw on one
// bid => step (ii)'s WHERE status='pending' lets exactly one side match a row. No read-then-write
// gap anywhere.
"use strict";

const { getDb } = require("../../db");
const repository = require("./repository");
const tripsRepository = require("../trips/repository");
const driversService = require("../drivers/service");
const { insertEvent: insertOutboxEvent } = require("../../db/events");
const { NotFoundError, ForbiddenError, ConflictError, BadRequestError } = require("../../middleware/error");

function nowIso() {
  return new Date().toISOString();
}

function toPublicBid(row) {
  return {
    id: row.id,
    trip_id: row.trip_id,
    driver_id: row.driver_id,
    amount_cents: row.amount_cents,
    note: row.note,
    status: row.status,
    created_at: row.created_at,
    ...(row.trip_status !== undefined ? { trip_status: row.trip_status } : {}),
    ...(row.trip_ride_type !== undefined ? { trip_ride_type: row.trip_ride_type } : {}),
  };
}

function placeBid(tripId, driverId, { amount_cents, note }) {
  // Approval gate — an unapproved driver cannot bid (403), same gate as instant accept.
  driversService.assertApproved(driverId);

  const trip = tripsRepository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.status !== "bidding") {
    throw new ConflictError(`trip ${tripId} is not open for bids (status "${trip.status}")`);
  }
  if (trip.max_fare_cents != null && amount_cents > trip.max_fare_cents) {
    throw new BadRequestError(`bid exceeds the rider's max fare of ${trip.max_fare_cents}`);
  }

  try {
    const id = repository.insertBid({ tripId, driverId, amountCents: amount_cents, note });
    return toPublicBid(repository.findById(id));
  } catch (err) {
    if (err && typeof err.code === "string" && err.code.startsWith("SQLITE_CONSTRAINT")) {
      throw new ConflictError("you already have a bid on this trip");
    }
    throw err;
  }
}

function listBidsForTrip(tripId, riderId) {
  const trip = tripsRepository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.rider_id !== riderId) throw new ForbiddenError("you are not the rider on this trip");
  return repository.listForTrip(tripId).map(toPublicBid);
}

function acceptBid(tripId, bidId, riderId) {
  const trip = tripsRepository.findById(tripId);
  if (!trip) throw new NotFoundError(`trip ${tripId} not found`);
  if (trip.rider_id !== riderId) throw new ForbiddenError("you are not the rider on this trip");
  if (trip.status !== "bidding") {
    throw new ConflictError(`trip ${tripId} is not open for bid acceptance (status "${trip.status}")`);
  }
  const bid = repository.findById(bidId);
  if (!bid || bid.trip_id !== tripId) throw new NotFoundError(`bid ${bidId} not found on this trip`);

  // .immediate(): this moves the trip into a matched (billable) state and fans out to bids.
  const run = getDb().transaction(() => {
    const matchedAt = nowIso();

    // (i) claim the trip — exactly one accept flips bidding -> matched with the winner + locked fare.
    const claimedTrip = tripsRepository.matchFromBidding(tripId, bid.driver_id, bid.amount_cents, matchedAt);
    if (claimedTrip === 0) {
      throw new ConflictError(`trip ${tripId} is no longer open (another bid was accepted)`);
    }

    // (ii) claim the bid — lost to a withdraw / another accept => 0 rows.
    const claimedBid = repository.acceptBidAtomic(bidId, tripId);
    if (claimedBid === 0) {
      throw new ConflictError(`bid ${bidId} is no longer pending`);
    }

    const loserDriverIds = repository.listOtherPendingDrivers(tripId, bidId);
    repository.rejectOtherBids(tripId, bidId);

    // Working outbox: the relay notifies winner + losers.
    insertOutboxEvent("bid.accepted", "trip", tripId, {
      winning_bid_id: bidId,
      winner_driver_id: bid.driver_id,
      loser_driver_ids: loserDriverIds,
      rider_id: riderId,
      amount_cents: bid.amount_cents,
    });
    // Lifecycle event stays on the untouched precursor, exactly like a normal instant match.
    tripsRepository.insertEvent(tripId, "trip.matched", {
      trip_id: tripId,
      driver_id: bid.driver_id,
      via: "bid",
      bid_id: bidId,
    });

    return tripsRepository.findById(tripId);
  });

  const tripRow = run.immediate();
  return {
    trip: {
      id: tripRow.id,
      status: tripRow.status,
      driver_id: tripRow.driver_id,
      fare_cents: tripRow.fare_cents,
    },
    bid: toPublicBid(repository.findById(bidId)),
  };
}

function withdrawBid(tripId, bidId, driverId) {
  const bid = repository.findById(bidId);
  if (!bid || bid.trip_id !== tripId) throw new NotFoundError(`bid ${bidId} not found on this trip`);
  if (bid.driver_id !== driverId) throw new ForbiddenError("you are not the owner of this bid");

  const changes = repository.withdrawBidAtomic(bidId, driverId);
  if (changes === 0) {
    throw new ConflictError(`bid ${bidId} is no longer pending`);
  }
  return toPublicBid(repository.findById(bidId));
}

function listForDriver(driverId, { page, size }) {
  const offset = (page - 1) * size;
  const rows = repository.listForDriver(driverId, { limit: size, offset });
  const total = repository.countForDriver(driverId);
  return { items: rows.map(toPublicBid), total, page, size };
}

module.exports = {
  placeBid,
  listBidsForTrip,
  acceptBid,
  withdrawBid,
  listForDriver,
  toPublicBid,
};
