// HTTP client for the Trips service (services/trips). Trips used to be modules in this process
// (src/modules/trips + src/modules/bidding); now it is its own service with its own database.
// This file is the ONLY place in the monolith that knows that.
//
// Two kinds of call:
//   * As the signed-in user (web pages): we forward the user's own token, so the Trips service
//     checks who they are and what they may do - exactly as if they had called it directly.
//   * Internal (payments, ratings, admin): service-to-service reads on /internal/*.
//
// Errors keep their meaning: a 400/401/403/404/409 from Trips becomes the same error here (so the
// web pages show the same message as before); a timeout or 5xx becomes 503.
"use strict";

const config = require("../config");
const logger = require("../logger");
const { AppError } = require("../middleware/error");
const { createServiceTokenSource } = require("./serviceToken");

// Area B: /internal/* calls go out as the monolith itself (Keycloak client credentials, aud=trips-api).
const serviceToken = createServiceTokenSource({
  tokenUrl: config.keycloakTokenUrl,
  clientId: config.keycloakClientId,
  clientSecret: config.keycloakClientSecret,
  timeoutMs: config.keycloakTimeoutMs,
});

async function call(method, path, { token, body, query, requestId, retried } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const internal = Boolean(token) === false && path.startsWith("/internal/");
  if (internal) {
    try {
      headers.Authorization = `Bearer ${await serviceToken()}`;
    } catch (err) {
      logger.error({ err: err.message, path, requestId }, "could not get a service token from Keycloak");
      throw new AppError(503, "trips service unavailable");
    }
  }
  if (requestId) headers["X-Request-Id"] = requestId; // one id across the seam

  let url = config.tripsUrl + path;
  if (query) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null));
    if ([...qs].length) url += `?${qs}`;
  }

  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(config.tripsTimeoutMs),
    });
  } catch (err) {
    logger.error({ err: err.message, path, requestId }, "trips service unreachable");
    throw new AppError(503, "trips service unavailable");
  }

  if (res.status === 401 && internal && retried === undefined) {
    // Our cached token was refused (e.g. Keycloak restarted with new keys): get a fresh one, try once more.
    serviceToken.invalidate();
    return call(method, path, { token, body, query, requestId, retried: true });
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.ok) return { body: json, headers: res.headers };
  if ([400, 401, 403, 404, 409].includes(res.status)) {
    throw new AppError(res.status, (json && json.error) || `trips service said ${res.status}`, json && json.details);
  }
  logger.error({ status: res.status, path, requestId }, "trips service error");
  throw new AppError(503, "trips service unavailable");
}

const ok = async (p) => (await p).body;

// ---- as the signed-in user ----------------------------------------------------------------------

function asUser(token, requestId) {
  const o = (extra) => ({ token, requestId, ...extra });
  return {
    requestTrip: (input) => ok(call("POST", "/trips", o({ body: input }))),
    async listTrips({ page, size }) {
      const r = await call("GET", "/trips", o({ query: { page, size } }));
      return { items: r.body, total: Number(r.headers.get("x-total-count") || 0) };
    },
    getTrip: (id) => ok(call("GET", `/trips/${id}`, o())),
    listAvailable: ({ page, size, vehicle_type }) => ok(call("GET", "/trips/available", o({ query: { page, size, vehicle_type } }))),
    acceptTrip: (id) => ok(call("POST", `/trips/${id}/accept`, o())),
    startTrip: (id) => ok(call("POST", `/trips/${id}/start`, o())),
    completeTrip: (id) => ok(call("POST", `/trips/${id}/complete`, o())),
    cancelTrip: (id, reasonCode) => ok(call("POST", `/trips/${id}/cancel`, o({ body: reasonCode ? { reason_code: reasonCode } : {} }))),
    driverCancelTrip: (id, reasonCode) => ok(call("POST", `/trips/${id}/driver-cancel`, o({ body: reasonCode ? { reason_code: reasonCode } : {} }))),
    dispatchTrip: (id) => ok(call("POST", `/trips/${id}/dispatch`, o())),
    listBids: (tripId) => ok(call("GET", `/trips/${tripId}/bids`, o())),
    placeBid: (tripId, bid) => ok(call("POST", `/trips/${tripId}/bids`, o({ body: bid }))),
    acceptBid: (tripId, bidId) => ok(call("POST", `/trips/${tripId}/bids/${bidId}/accept`, o())),
    withdrawBid: (tripId, bidId) => ok(call("POST", `/trips/${tripId}/bids/${bidId}/withdraw`, o())),
  };
}

// ---- internal (service-to-service) --------------------------------------------------------------

// One trip, or null if it does not exist.
async function findTrip(id, requestId) {
  try {
    return await ok(call("GET", `/internal/trips/${id}`, { requestId }));
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
}

async function findBid(id, requestId) {
  try {
    return await ok(call("GET", `/internal/bids/${id}`, { requestId }));
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
}

async function listAllTrips({ page, size }, requestId) {
  const r = await call("GET", "/internal/trips", { query: { page, size }, requestId });
  return { items: r.body, total: Number(r.headers.get("x-total-count") || 0), page, size };
}

function cancellationReasons(role, requestId) {
  return ok(call("GET", "/internal/cancellation-reasons", { query: { role }, requestId }));
}

module.exports = { asUser, findTrip, findBid, listAllTrips, cancellationReasons };
