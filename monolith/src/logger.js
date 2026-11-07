// Structured JSON logging (pino). One logger instance, shared everywhere, so log shape is
// consistent whether it's app bootstrap, a request, or a background concern logging.
"use strict";

const pino = require("pino");
const config = require("./config");

const logger = pino({
  level: config.logLevel,
  base: { service: "bangkok-ride" },
  timestamp: pino.stdTimeFunctions.isoTime,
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
