// zod -> 400 with field-level details. Wrap any route body/query/params schema with this so
// validation failures never reach a handler; handlers can trust req.body/query/params shape.
"use strict";

const { BadRequestError } = require("./error");

function formatZodError(zodError) {
  return zodError.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

function validateBody(schema) {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return next(new BadRequestError("validation failed", formatZodError(result.error)));
    }
    req.body = result.data;
    next();
  };
}

function validateQuery(schema) {
  return (req, _res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      return next(new BadRequestError("validation failed", formatZodError(result.error)));
    }
    req.query = result.data;
    next();
  };
}

module.exports = { validateBody, validateQuery };
