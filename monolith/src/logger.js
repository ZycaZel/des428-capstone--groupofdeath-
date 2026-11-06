// Structured JSON logging (pino). One logger instance, shared everywhere, so log shape is
// consistent whether it's app bootstrap, a request, or a background concern logging.
"use strict";

const pino = require("pino");
const config = require("./config");

const logger = pino({
  level: config.logLevel,
  base: { service: "bangkok-ride" },
  timestamp: pino.stdTimeFunctions.isoTime,
});

module.exports = logger;
