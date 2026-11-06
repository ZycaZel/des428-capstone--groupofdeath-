// The Trips service checks every token ITSELF (it does not trust the gateway or the monolith).
// Tokens are the monolith's HS256 JWTs { sub, role, email } for now; Area B swaps this for Keycloak.
"use strict";

const jwt = require("jsonwebtoken");
const config = require("./config");
const { UnauthorizedError } = require("./errors");

function authenticate(req, _res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return next(new UnauthorizedError("missing bearer token"));
  try {
    req.auth = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
    next();
  } catch (err) {
    next(new UnauthorizedError(`invalid token: ${err.message}`));
  }
}

function requireRole(role) {
  return (req, res, next) =>
    authenticate(req, res, (err) => {
      if (err) return next(err);
      if (req.auth.role !== role) return next(new UnauthorizedError(`${role} token required`));
      next();
    });
}

module.exports = {
  authenticate,
  requireRider: requireRole("rider"),
  requireDriver: requireRole("driver"),
  requireAdmin: requireRole("admin"),
};
