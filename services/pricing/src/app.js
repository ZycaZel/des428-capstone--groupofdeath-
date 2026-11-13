// Pricing service HTTP API.
//
// PUBLIC (nginx routes these from the outside, same paths and JSON as the old monolith):
//   GET /pricing/quote     fare quote for a pickup/dropoff and vehicle class
//   GET /vehicle-types     the vehicle-class catalog
//
// INTERNAL (only reachable inside the Docker network; nginx does NOT route /internal):
//   GET  /internal/catalog   zones + vehicle types with ids (the monolith caches this)
//   POST /internal/locate    distance, zone and vehicle type for a new trip (unrounded)
//   POST /internal/fare      the fare for a trip being completed
"use strict";

const express = require("express");
const { randomUUID } = require("node:crypto");
const { z } = require("zod");
const { trace } = require("@opentelemetry/api");
const db = require("./db");
const fares = require("./fares");
const { requireServiceToken } = require("./auth");

const DEFAULT_VEHICLE_SLUG = "economy";

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

// --- validation (same rules and same 400 shape as the monolith's zod middleware) -------------
const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);
const pointsSchema = z.object({
  pickup_lat: latitude,
  pickup_lng: longitude,
  dropoff_lat: latitude,
  dropoff_lng: longitude,
  vehicle_type: z.string().min(1).optional(),
});
const fareSchema = z.object({
  distance_km: z.number().nonnegative(),
  zone_id: z.number().int().positive(),
  vehicle_type_id: z.number().int().positive(),
});

function parse(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    const details = result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    throw new HttpError(400, "validation failed", details);
  }
  return result.data;
}

// --- shared lookups ----------------------------------------------------------------------------
async function resolveVehicleType(slug) {
  const wanted = slug || DEFAULT_VEHICLE_SLUG;
  const vt = await db.findVehicleTypeBySlug(wanted);
  if (!vt) throw new HttpError(400, `unknown vehicle_type "${wanted}"`);
  return vt;
}

async function resolveZoneForPoint(lat, lng) {
  const name = fares.resolveZoneName(lat, lng);
  const zone = await db.findZoneByName(name);
  // Seed and fares.js boxes must stay in lockstep; drift is a server bug, not a client error.
  if (!zone) throw new HttpError(500, `zone "${name}" is not seeded`);
  return zone;
}

// Everything a quote and a new trip need, computed once, distance NOT rounded.
async function locate(p) {
  const distanceKm = fares.haversineKm(p.pickup_lat, p.pickup_lng, p.dropoff_lat, p.dropoff_lng);
  const estMinutes = fares.estimateMinutes(distanceKm);
  const zone = await resolveZoneForPoint(p.pickup_lat, p.pickup_lng);
  const vt = await resolveVehicleType(p.vehicle_type);
  const fareCents = fares.computeFareCents(distanceKm, estMinutes, zone.surge_multiplier * vt.fare_multiplier);
  return { distanceKm, estMinutes, zone, vt, fareCents };
}

function publicVehicleType(vt) {
  return {
    id: vt.id,
    slug: vt.slug,
    name: vt.name,
    fare_multiplier: vt.fare_multiplier,
    max_seats: vt.max_seats,
  };
}

// Small helper: Express 4 does not catch errors thrown in async handlers by itself.
const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function buildApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  // Correlation id: reuse the one nginx sent, or make one. Echo it back.
  app.use((req, res, next) => {
    req.id = req.get("X-Request-Id") || randomUUID();
    res.set("X-Request-Id", req.id);
    next();
  });

  // One structured JSON log line per request.
  app.use((req, res, next) => {
    const t0 = process.hrtime.bigint();
    res.on("finish", () => {
      if (process.env.NODE_ENV === "test") return;
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      const span = trace.getActiveSpan();
      console.log(JSON.stringify({
        level: res.statusCode >= 500 ? "error" : "info",
        service: "pricing",
        requestId: req.id,
        trace_id: span ? span.spanContext().traceId : undefined,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Number(ms.toFixed(2)),
      }));
    });
    next();
  });

  // Liveness: the process is up. Never touches the database.
  app.get("/health", (_req, res) => res.json({ status: "ok", service: "pricing" }));

  // Readiness: the database answers.
  app.get("/ready", handle(async (_req, res) => {
    await db.ping();
    res.json({ status: "ok" });
  }));

  // ---- public ----
  app.get("/pricing/quote", handle(async (req, res) => {
    const q = parse(pointsSchema, req.query);
    const r = await locate(q);
    res.json({
      distance_km: Number(r.distanceKm.toFixed(3)),
      est_minutes: Number(r.estMinutes.toFixed(1)),
      zone_id: r.zone.id,
      zone_name: r.zone.name,
      surge_multiplier: r.zone.surge_multiplier,
      vehicle_type: r.vt.slug,
      vehicle_multiplier: r.vt.fare_multiplier,
      fare_cents: r.fareCents,
    });
  }));

  app.get("/vehicle-types", handle(async (_req, res) => {
    const rows = await db.listVehicleTypes();
    res.json(rows.map(publicVehicleType));
  }));

  // Area B: every /internal call must carry a service token from Keycloak (see auth.js).
  app.use("/internal", requireServiceToken);

  // ---- internal (monolith -> pricing) ----
  app.get("/internal/catalog", handle(async (_req, res) => {
    const [zones, vehicleTypes] = await Promise.all([db.listZones(), db.listVehicleTypes()]);
    res.json({ zones, vehicle_types: vehicleTypes });
  }));

  app.post("/internal/locate", handle(async (req, res) => {
    const p = parse(pointsSchema, req.body);
    const r = await locate(p);
    res.json({
      distance_km: r.distanceKm, // unrounded on purpose: the trip stores it and re-prices from it
      zone_id: r.zone.id,
      vehicle_type_id: r.vt.id,
      vehicle_type: r.vt.slug,
      fare_cents: r.fareCents,
    });
  }));

  app.post("/internal/fare", handle(async (req, res) => {
    const f = parse(fareSchema, req.body);
    const zone = await db.findZoneById(f.zone_id);
    if (!zone) throw new HttpError(400, `unknown zone_id ${f.zone_id}`);
    const vt = await db.findVehicleTypeById(f.vehicle_type_id);
    const multiplier = vt ? vt.fare_multiplier : 1.0; // same fallback as the monolith had
    const estMinutes = fares.estimateMinutes(f.distance_km);
    res.json({
      fare_cents: fares.computeFareCents(f.distance_km, estMinutes, zone.surge_multiplier * multiplier),
    });
  }));

  // 404 + error handler, same JSON shape as the monolith ({ error, details?, requestId }).
  app.use((req, res) => {
    res.status(404).json({ error: `route not found: ${req.method} ${req.originalUrl}`, requestId: req.id });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof SyntaxError && err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "invalid JSON body", requestId: req.id });
    }
    const status = err instanceof HttpError ? err.status : 500;
    const body = { error: status >= 500 ? "internal server error" : err.message, requestId: req.id };
    if (err instanceof HttpError && err.details !== undefined) body.details = err.details;
    if (status >= 500) {
      console.error(JSON.stringify({ level: "error", service: "pricing", requestId: req.id, err: err.message }));
    }
    res.status(status).json(body);
  });

  return app;
}

module.exports = { buildApp };
