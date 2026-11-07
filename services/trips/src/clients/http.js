// One small JSON-over-HTTP helper for calls to other services, with a timeout.
// A 400 from the other side is passed on as our own 400 (the client sent something bad);
// a 404 is returned as null; anything else that fails becomes 503 "<service> unavailable".
// No retries yet: timeouts + retries with backoff + idempotency keys are Area D's work.
"use strict";

const config = require("../config");
const { AppError, BadRequestError, UnavailableError } = require("../errors");

async function callJson(service, baseUrl, method, path, body, requestId, token) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (requestId) headers["X-Request-Id"] = requestId; // one id across every hop
  if (token) headers.Authorization = `Bearer ${token}`; // Area B: service-to-service token

  let res;
  try {
    res = await fetch(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(config.httpTimeoutMs),
    });
  } catch (err) {
    console.error(JSON.stringify({ level: "error", service: "trips", msg: `${service} unreachable`, path, requestId, err: err.message }));
    throw new UnavailableError(`${service} service unavailable`);
  }

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.ok) return json;
  if (res.status === 404) return null;
  if (res.status === 400) throw new BadRequestError((json && json.error) || "bad request", json && json.details);
  if (res.status === 403) throw new AppError(403, (json && json.error) || "forbidden");
  if (res.status === 401) {
    // Area B: the other service refused our token; the caller may fetch a fresh one and retry.
    throw Object.assign(new UnavailableError(`${service} service unavailable`), { tokenRejected: true });
  }
  console.error(JSON.stringify({ level: "error", service: "trips", msg: `${service} error`, status: res.status, path, requestId }));
  throw new UnavailableError(`${service} service unavailable`);
}

module.exports = { callJson };
