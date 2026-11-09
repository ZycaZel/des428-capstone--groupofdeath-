// One small JSON-over-HTTP helper for calls to other services.
// A 400 from the other side is passed on as our own 400 (the client sent something bad);
// a 404 is returned as null; anything else that fails becomes 503 "<service> unavailable".
//
// Area D: timeout + retries with exponential backoff and full jitter + Idempotency-Key.
//   - Retried only when we cannot know whether the other side did the work: the call threw
//     (connection refused or reset, or our own timeout) or the answer was 502/503/504.
//   - Never retried: other 4xx answers (asking again gets the same answer), and 401 (Area B: the
//     caller fetches a fresh token instead).
//   - Only requests that are safe to repeat are retried: GET, or a write that carries an
//     Idempotency-Key, so the other side can recognise the repeat and save it once.
//   - Worst case with the defaults: 3 attempts x 2 s + about 0.3 s of waiting = about 6.3 s, under the
//     10 s the completion saga waits before its own sweep retries (ADR 003, section 5).
"use strict";

const config = require("../config");
const { AppError, BadRequestError, UnavailableError } = require("../errors");

const RETRYABLE_STATUS = new Set([502, 503, 504]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Full jitter: a random wait between 0 and base * 2^(retry - 1). Exponential, so a struggling
// service gets more room each time; random, so many callers do not all retry at the same instant.
function backoffMs(retry) {
  return Math.floor(Math.random() * config.httpRetryBaseMs * 2 ** (retry - 1));
}

function log(level, msg, fields) {
  const line = JSON.stringify({ level, service: "trips", msg, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

async function callJson(service, baseUrl, method, path, body, requestId, token, { idempotencyKey } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (requestId) headers["X-Request-Id"] = requestId; // one id across every hop
  if (token) headers.Authorization = `Bearer ${token}`; // Area B: service-to-service token
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey; // the SAME key on every attempt
  const payload = body === undefined ? undefined : JSON.stringify(body);

  const safeToRepeat = method === "GET" || Boolean(idempotencyKey);
  const attempts = safeToRepeat ? config.httpRetries + 1 : 1;

  let res;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      const waitMs = backoffMs(attempt - 1);
      log("warn", `retrying ${service}`, { path, attempt, waitMs, requestId });
      await sleep(waitMs);
    }
    try {
      res = await fetch(baseUrl + path, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(config.httpTimeoutMs),
      });
    } catch (err) {
      res = undefined;
      if (attempt < attempts) {
        log("warn", `${service} call failed`, { path, attempt, requestId, err: err.message });
        continue;
      }
      log("error", `${service} unreachable`, { path, attempt, requestId, err: err.message });
      throw new UnavailableError(`${service} service unavailable`);
    }
    if (RETRYABLE_STATUS.has(res.status) && attempt < attempts) {
      log("warn", `${service} answered ${res.status}`, { path, attempt, requestId });
      await res.text().catch(() => "");
      continue;
    }
    break;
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
  log("error", `${service} error`, { status: res.status, path, requestId });
  throw new UnavailableError(`${service} service unavailable`);
}

module.exports = { callJson };
