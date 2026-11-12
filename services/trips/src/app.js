// Trips service HTTP API. Public paths, validation rules and JSON are the SAME as the monolith's
// (src/modules/trips/routes.js + src/modules/bidding/routes.js), so clients notice nothing when
// nginx starts sending them here.
//
// Public (through nginx):  /trips/*  and  /drivers/me/bids
//   (except /trips/:id/rating and /trips/:id/driver-rating: ratings stay in the monolith)
// Internal (Docker network only, nginx blocks /internal/):
//   GET  /internal/trips/:id         one trip (monolith: payments + ratings participant checks)
//   GET  /internal/trips/:id/events  the trip's lifecycle log (tests, debugging)
//   GET  /internal/trips             all trips, paged (monolith: admin pages)
//   GET  /internal/bids/:id          one bid (monolith: the driver's "withdraw bid" button)
//   GET  /internal/cancellation-reasons?role=rider|driver   (monolith: cancel forms)
//   POST /internal/scheduler/run     run the scheduled-trip sweep now (tests)
//   POST /internal/test/reset        wipe tables (tests only, needs ENABLE_TEST_RESET=true)
"use strict";

const express = require("express");
const { randomUUID } = require("node:crypto");
const { z } = require("zod");
const { trace } = require("@opentelemetry/api");
const config = require("./config");
const db = require("./db");
const service = require("./service");
const repo = require("./repository");
const { authenticate, requireRider, requireDriver } = require("./auth");
const { requireServiceToken } = require("./serviceAuth");
const { AppError, BadRequestError, NotFoundError } = require("./errors");

// ---- validation (copied from the monolith's route files) -------------------------------------
const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);
const requestTripSchema = z.object({
  pickup_addr: z.string().min(1),
  pickup_lat: latitude,
  pickup_lng: longitude,
  dropoff_addr: z.string().min(1),
  dropoff_lat: latitude,
  dropoff_lng: longitude,
  vehicle_type: z.string().min(1).optional(),
  ride_type: z.enum(["instant", "bidding"]).optional(),
  max_fare_cents: z.coerce.number().int().min(1).optional(),
  scheduled_at: z.string().min(1).optional(),
});
const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});
const availableQuerySchema = paginationSchema.extend({ vehicle_type: z.string().min(1).optional() });
const bidSchema = z.object({
  amount_cents: z.coerce.number().int().min(1),
  note: z.string().max(500).optional(),
});

function validate(schema, where) {
  return (req, _res, next) => {
    const result = schema.safeParse(req[where]);
    if (!result.success) {
      const details = result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      return next(new BadRequestError("validation failed", details));
    }
    req[where] = result.data;
    next();
  };
}

function parseId(raw, label = "id") {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new BadRequestError(`${label} must be a positive integer`);
  return id;
}

function idempotencyKeyOf(req) {
  const h = req.headers["idempotency-key"];
  return typeof h === "string" && h.trim() ? h.trim() : null;
}

function reasonCodeOf(req) {
  return req.body && typeof req.body.reason_code === "string" && req.body.reason_code.trim()
    ? req.body.reason_code.trim()
    : null;
}

// Express 4 does not catch errors from async handlers by itself.
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function buildApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false }));

  // Correlation id: reuse the one we were given (nginx / the monolith), or make one. Echo it back.
  app.use((req, res, next) => {
    req.id = req.get("X-Request-Id") || randomUUID();
    res.set("X-Request-Id", req.id);
    next();
  });

  // One structured JSON log line per request.
  app.use((req, res, next) => {
    const t0 = process.hrtime.bigint();
    res.on("finish", () => {
      if (config.nodeEnv === "test") return;
      const span = trace.getActiveSpan();
      console.log(JSON.stringify({
        level: res.statusCode >= 500 ? "error" : "info",
        service: "trips",
        requestId: req.id,
        trace_id: span ? span.spanContext().traceId : undefined,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Number((Number(process.hrtime.bigint() - t0) / 1e6).toFixed(2)),
      }));
    });
    next();
  });

  app.get("/health", (_req, res) => res.json({ status: "ok", service: "trips" }));
  app.get("/ready", h(async (_req, res) => {
    await db.ping();
    res.json({ status: "ok" });
  }));

  // ---- public: trips ----
  app.post("/trips", requireRider, validate(requestTripSchema, "body"), h(async (req, res) => {
    const { statusCode, body } = await service.requestTrip(req.auth.sub, req.body, idempotencyKeyOf(req), "POST /trips", req.id);
    res.status(statusCode).location(`/trips/${body.id}`).json(body);
  }));

  app.get("/trips", authenticate, validate(paginationSchema, "query"), h(async (req, res) => {
    const { items, total, page } = await service.listTrips(req.auth, req.query);
    res.set("X-Total-Count", String(total)).set("X-Page", String(page)).json(items);
  }));

  // Before /trips/:id so "available" is never parsed as an id.
  app.get("/trips/available", requireDriver, validate(availableQuerySchema, "query"), h(async (req, res) => {
    const { items, page } = await service.listAvailable(req.query, req.query.vehicle_type, req.id);
    res.set("X-Page", String(page)).json(items);
  }));

  app.get("/trips/:id", authenticate, h(async (req, res) => {
    res.json(await service.getTrip(parseId(req.params.id, "trip id"), req.auth));
  }));

  app.post("/trips/:id/accept", requireDriver, h(async (req, res) => {
    const tripId = parseId(req.params.id, "trip id");
    const { statusCode, body } = await service.acceptTrip(tripId, req.auth.sub, idempotencyKeyOf(req), `POST /trips/${tripId}/accept`, req.id);
    res.status(statusCode).json(body);
  }));

  app.post("/trips/:id/dispatch", requireRider, h(async (req, res) => {
    res.json(await service.dispatchTrip(parseId(req.params.id, "trip id"), req.auth.sub, req.id));
  }));

  app.post("/trips/:id/start", requireDriver, h(async (req, res) => {
    res.json(await service.startTrip(parseId(req.params.id, "trip id"), req.auth.sub));
  }));

  app.post("/trips/:id/complete", requireDriver, h(async (req, res) => {
    res.json(await service.completeTrip(parseId(req.params.id, "trip id"), req.auth.sub, req.id));
  }));

  app.post("/trips/:id/cancel", requireRider, h(async (req, res) => {
    res.json(await service.cancelTrip(parseId(req.params.id, "trip id"), req.auth.sub, reasonCodeOf(req), req.id));
  }));

  app.post("/trips/:id/driver-cancel", requireDriver, h(async (req, res) => {
    res.json(await service.driverCancelTrip(parseId(req.params.id, "trip id"), req.auth.sub, reasonCodeOf(req), req.id));
  }));

  // ---- public: bidding ----
  app.get("/drivers/me/bids", requireDriver, validate(paginationSchema, "query"), h(async (req, res) => {
    const { items, total, page } = await service.listBidsForDriver(req.auth.sub, req.query);
    res.set("X-Total-Count", String(total)).set("X-Page", String(page)).json(items);
  }));

  app.post("/trips/:id/bids", requireDriver, validate(bidSchema, "body"), h(async (req, res) => {
    res.status(201).json(await service.placeBid(parseId(req.params.id, "trip id"), req.auth.sub, req.body, req.id));
  }));

  app.get("/trips/:id/bids", requireRider, h(async (req, res) => {
    res.json(await service.listBidsForTrip(parseId(req.params.id, "trip id"), req.auth.sub));
  }));

  app.post("/trips/:id/bids/:bidId/accept", requireRider, h(async (req, res) => {
    res.json(await service.acceptBid(parseId(req.params.id, "trip id"), parseId(req.params.bidId, "bid id"), req.auth.sub, req.id));
  }));

  app.post("/trips/:id/bids/:bidId/withdraw", requireDriver, h(async (req, res) => {
    res.json(await service.withdrawBid(parseId(req.params.id, "trip id"), parseId(req.params.bidId, "bid id"), req.auth.sub));
  }));

  // ---- internal (service-to-service) ----
  // Area B: nginx hides /internal/ from outside, AND every call must carry the monolith's service token.
  app.use("/internal", requireServiceToken);
  app.get("/internal/trips/:id", h(async (req, res) => {
    const trip = await repo.findById(db.pool, parseId(req.params.id, "trip id"));
    if (!trip) throw new NotFoundError("trip not found");
    res.json(service.toPublicTrip(trip));
  }));

  app.get("/internal/trips/:id/events", h(async (req, res) => {
    res.json(await repo.listEvents(db.pool, parseId(req.params.id, "trip id")));
  }));

  app.get("/internal/trips", validate(paginationSchema, "query"), h(async (req, res) => {
    const { items, total, page } = await service.listAll(req.query);
    res.set("X-Total-Count", String(total)).set("X-Page", String(page)).json(items);
  }));

  app.get("/internal/bids/:id", h(async (req, res) => {
    const bid = await repo.findBidById(db.pool, parseId(req.params.id, "bid id"));
    if (!bid) throw new NotFoundError("bid not found");
    res.json(service.toPublicBid(bid));
  }));

  app.get("/internal/cancellation-reasons", h(async (req, res) => {
    const role = req.query.role === "rider" || req.query.role === "driver" ? req.query.role : null;
    res.json(await repo.listCancellationReasons(db.pool, role));
  }));

  app.post("/internal/scheduler/run", h(async (req, res) => {
    const now = req.body && req.body.now ? req.body.now : undefined;
    res.json({ dispatched: await service.dispatchDueScheduledTrips(now) });
  }));

  // Area D: widen placeBid's race window on demand (race test / demo). Only with ENABLE_FAULT_SWITCHES.
  if (config.enableFaultSwitches) {
    app.post("/internal/faults/bid-race-window", h(async (req, res) => {
      res.json({ ms: service.setBidRaceWindow(req.body && req.body.ms) });
    }));
  }

  if (config.enableTestReset) {
    app.post("/internal/test/reset", h(async (_req, res) => {
      await db.resetForTests();
      res.json({ status: "reset" });
    }));
  }

  // ---- 404 + errors (same JSON shape as the monolith) ----
  app.use((req, res) => {
    res.status(404).json({ error: `route not found: ${req.method} ${req.originalUrl}`, requestId: req.id });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof SyntaxError && err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "invalid JSON body", requestId: req.id });
    }
    const status = err instanceof AppError ? err.statusCode : 500;
    const body = { error: status >= 500 && status !== 503 ? "internal server error" : err.message, requestId: req.id };
    if (err instanceof AppError && err.details !== undefined) body.details = err.details;
    if (status >= 500) {
      console.error(JSON.stringify({ level: "error", service: "trips", requestId: req.id, err: err.message, stack: err.stack }));
    }
    res.status(status).json(body);
  });

  return app;
}

module.exports = { buildApp };
