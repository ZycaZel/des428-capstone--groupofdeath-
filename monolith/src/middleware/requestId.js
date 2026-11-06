// Assigns (or trusts an inbound) request id, echoes it back on the response, and stamps it on
// req so every downstream log line and error response can carry it for correlation.
"use strict";

const { v4: uuidv4 } = require("uuid");

const HEADER = "x-request-id";

function requestId(req, res, next) {
  const incoming = req.headers[HEADER];
  const id = typeof incoming === "string" && incoming.trim() ? incoming.trim() : uuidv4();
  req.id = id;
  res.setHeader("X-Request-Id", id);
  next();
}

module.exports = { requestId, REQUEST_ID_HEADER: HEADER };
