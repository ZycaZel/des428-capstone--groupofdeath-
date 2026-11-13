// Structured JSON logging (pino). One logger instance, shared everywhere, so log shape is
// consistent whether it's app bootstrap, a request, or a background concern logging.
"use strict";

const pino = require("pino");
const { trace } = require("@opentelemetry/api");
const config = require("./config");

const logger = pino({
  level: config.logLevel,
  base: { service: "bangkok-ride" },
  timestamp: pino.stdTimeFunctions.isoTime,
  // Area E: pino calls this once per log line and merges whatever it returns into that line -
  // so every log line (pino-http's own request lines, and every logger.info/warn/error call
  // anywhere in the app) gets trace_id/span_id for free, with no change to any call site and no
  // change to the redact list below.
  mixin() {
    const span = trace.getActiveSpan();
    if (!span) return {};
    const { traceId, spanId } = span.spanContext();
    return { trace_id: traceId, span_id: spanId };
  },
  // Area B: never write credentials to the logs. Anyone who can read logs could otherwise replay a
  // user's access token (5 min) or, worse, their refresh token (the whole Keycloak session).
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      'res.headers["set-cookie"]',
      "req.body.password",
      "req.body.refresh_token",
    ],
    censor: "[REDACTED]",
  },
});

module.exports = logger;
