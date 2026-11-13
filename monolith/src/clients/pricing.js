// HTTP client for the Pricing service (services/pricing). Pricing used to be a module in this
// process; now it is its own service with its own database, so every fare question goes over
// the network. This file is the ONLY place in the monolith that knows that.
//
// Two kinds of call:
//   1. Per-request calls (locate, fareFor): async, made BEFORE a SQLite transaction starts,
//      because better-sqlite3 transactions are synchronous and cannot wait for a network reply.
//   2. The catalog (vehicle classes + zones): tiny reference data, cached in memory and refreshed
//      in the background, so the many synchronous callers (driver profile, web pages) stay
//      synchronous. A stale catalog for up to catalogRefreshMs is the tradeoff we accept.
//
// No retries yet: timeouts, retries with backoff and idempotency keys are Area D's work.
"use strict";

const config = require("../config");
const logger = require("../logger");
const { AppError, BadRequestError } = require("../middleware/error");
const { createServiceTokenSource } = require("./serviceToken");

// Area B: Pricing's /internal API only answers services that prove who they are.
const serviceToken = createServiceTokenSource({
  tokenUrl: config.keycloakTokenUrl,
  clientId: config.keycloakClientId,
  clientSecret: config.keycloakClientSecret,
  timeoutMs: config.pricingTimeoutMs,
});

async function call(method, path, body, requestId, retried = false) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (requestId) headers["X-Request-Id"] = requestId; // keep one id across the seam
  try {
    headers.Authorization = `Bearer ${await serviceToken()}`;
  } catch (err) {
    logger.error({ err: err.message, path, requestId }, "could not get a service token from Keycloak");
    throw new AppError(503, "pricing service unavailable");
  }

  let res;
  try {
    res = await fetch(config.pricingUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(config.pricingTimeoutMs),
    });
  } catch (err) {
    // Network error or timeout: the Pricing service is down or too slow.
    logger.error({ err: err.message, path, requestId }, "pricing service unreachable");
    throw new AppError(503, "pricing service unavailable");
  }

  if (res.status === 401 && retried === false) {
    // Our cached token was refused (e.g. Keycloak restarted with new keys): get a fresh one, try once more.
    logger.warn({ path, requestId }, "pricing refused our service token; retrying with a fresh one");
    serviceToken.invalidate();
    return call(method, path, body, requestId, true);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.status === 400) {
    // A client mistake Pricing caught (e.g. unknown vehicle_type): pass it on as our own 400.
    throw new BadRequestError((json && json.error) || "bad request", json && json.details);
  }
  if (!res.ok) {
    logger.error({ status: res.status, path, requestId }, "pricing service error");
    throw new AppError(503, "pricing service unavailable");
  }
  return json;
}

// ---- per-request calls ------------------------------------------------------------------------

// Distance (unrounded), zone id and vehicle-type id for a new trip. 400 on an unknown vehicle_type.
function locate(input, requestId) {
  return call(
    "POST",
    "/internal/locate",
    {
      pickup_lat: input.pickup_lat,
      pickup_lng: input.pickup_lng,
      dropoff_lat: input.dropoff_lat,
      dropoff_lng: input.dropoff_lng,
      vehicle_type: input.vehicle_type,
    },
    requestId
  );
}

// The fare a trip charges at completion, from what the trip stored at request time.
async function fareFor(trip, requestId) {
  const result = await call(
    "POST",
    "/internal/fare",
    { distance_km: trip.distance_km, zone_id: trip.zone_id, vehicle_type_id: trip.vehicle_type_id },
    requestId
  );
  return result.fare_cents;
}

// ---- cached catalog ---------------------------------------------------------------------------

let catalog = null; // { zones: [...], vehicle_types: [...] }
let loading = null;
let refreshTimer = null;
let lastFailureAt = 0;
const RETRY_AFTER_FAILURE_MS = 5000; // while Pricing is down, don't make every request wait

async function refreshCatalog() {
  const fresh = await call("GET", "/internal/catalog");
  catalog = fresh;
  return catalog;
}

// Make sure the catalog is loaded (first call waits; later calls return at once).
async function ensureCatalog() {
  if (catalog) return catalog;
  if (Date.now() - lastFailureAt < RETRY_AFTER_FAILURE_MS) {
    throw new AppError(503, "pricing catalog not loaded yet");
  }
  if (!loading) {
    loading = refreshCatalog()
      .catch((err) => {
        lastFailureAt = Date.now();
        throw err;
      })
      .finally(() => {
        loading = null;
      });
  }
  await loading;
  if (!refreshTimer && config.catalogRefreshMs > 0) {
    refreshTimer = setInterval(() => {
      refreshCatalog().catch((err) => logger.warn({ err: err.message }, "catalog refresh failed; keeping old copy"));
    }, config.catalogRefreshMs);
    refreshTimer.unref(); // never keep the process alive just for this
  }
  return catalog;
}

// Synchronous read of the cached catalog. Throws if nothing has loaded it yet.
function cachedCatalog() {
  if (!catalog) throw new AppError(503, "pricing catalog not loaded yet");
  return catalog;
}

module.exports = { locate, fareFor, ensureCatalog, cachedCatalog };
