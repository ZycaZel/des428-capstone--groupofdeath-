// Typed errors -> HTTP status, same JSON error shape as the monolith ({ error, details?, requestId }).
"use strict";

class AppError extends Error {
  constructor(statusCode, message, details) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}
const BadRequestError = class extends AppError { constructor(m = "bad request", d) { super(400, m, d); } };
const UnauthorizedError = class extends AppError { constructor(m = "unauthorized") { super(401, m); } };
const ForbiddenError = class extends AppError { constructor(m = "forbidden") { super(403, m); } };
const NotFoundError = class extends AppError { constructor(m = "not found") { super(404, m); } };
const ConflictError = class extends AppError { constructor(m = "conflict") { super(409, m); } };
const UnavailableError = class extends AppError { constructor(m = "service unavailable") { super(503, m); } };

module.exports = { AppError, BadRequestError, UnauthorizedError, ForbiddenError, NotFoundError, ConflictError, UnavailableError };
