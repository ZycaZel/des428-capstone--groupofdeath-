// Central typed error + the one place that turns any thrown error into an HTTP response.
// Every handler in the codebase throws AppError (or a subclass) instead of writing to `res`
// directly on failure, so the JSON error shape is guaranteed consistent across all six modules.
"use strict";

const logger = require("../logger");

class AppError extends Error {
  constructor(statusCode, message, details) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.details = details;
  }
}

class BadRequestError extends AppError {
  constructor(message = "bad request", details) {
    super(400, message, details);
    this.name = "BadRequestError";
  }
}

class UnauthorizedError extends AppError {
  constructor(message = "unauthorized") {
    super(401, message);
    this.name = "UnauthorizedError";
  }
}

class ForbiddenError extends AppError {
  constructor(message = "forbidden") {
    super(403, message);
    this.name = "ForbiddenError";
  }
}

class NotFoundError extends AppError {
  constructor(message = "not found") {
    super(404, message);
    this.name = "NotFoundError";
  }
}

class ConflictError extends AppError {
  constructor(message = "conflict") {
    super(409, message);
    this.name = "ConflictError";
  }
}

function notFound(req, res, _next) {
  res.status(404).json({ error: `route not found: ${req.method} ${req.originalUrl}`, requestId: req.id });
}

// Express recognises this as an error handler purely from its 4-arg arity, so the unused
// params still need to be declared.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  // express.json() reports a malformed body as a SyntaxError from body-parser, not as one of
  // our AppErrors — that is still a client mistake, so it's a 400, not a 500.
  if (err instanceof SyntaxError && "body" in err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "invalid JSON body", requestId: req.id });
  }

  const statusCode = err instanceof AppError ? err.statusCode : 500;
  const body = {
    error: err.message || "internal server error",
    requestId: req.id,
  };
  if (err instanceof AppError && err.details !== undefined) {
    body.details = err.details;
  }

  const logPayload = { requestId: req.id, statusCode, err };
  if (statusCode >= 500) {
    logger.error(logPayload, "unhandled error");
    body.error = "internal server error";
    delete body.details;
  } else {
    logger.warn(logPayload, "request error");
  }

  res.status(statusCode).json(body);
}

module.exports = {
  AppError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  notFound,
  errorHandler,
};
