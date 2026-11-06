// JWT verification + role gates. Tokens carry {sub, role, email}; role is 'rider', 'driver', or
// 'admin'. requireRider/requireDriver/requireAdmin both authenticate AND authorize in one step.
//
// authenticate reads the token from the Authorization: Bearer header FIRST, then falls back to the
// httpOnly `ride_token` cookie the EJS UI sets. Bearer clients (the JSON API, every existing test)
// are therefore completely unaffected; the browser just carries the same JWT in a cookie instead.
"use strict";

const jwt = require("jsonwebtoken");
const config = require("../config");
const { UnauthorizedError } = require("./error");

function signToken(payload) {
  return jwt.sign(payload, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
}

// Returns the raw token string from Bearer header (preferred) or the cookie, or null.
function extractToken(req) {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) return token;
  }
  if (req.cookies && typeof req.cookies[config.cookieName] === "string") {
    const cookieToken = req.cookies[config.cookieName].trim();
    if (cookieToken) return cookieToken;
  }
  return null;
}

// Non-throwing verify — returns the payload or null. Used by the UI's viewActor middleware.
function verifyToken(token) {
  try {
    return jwt.verify(token, config.jwtSecret);
  } catch {
    return null;
  }
}

function authenticate(req, _res, next) {
  const token = extractToken(req);
  if (!token) {
    return next(new UnauthorizedError("missing bearer token"));
  }
  try {
    req.auth = jwt.verify(token, config.jwtSecret);
    next();
  } catch (err) {
    next(new UnauthorizedError(`invalid token: ${err.message}`));
  }
}

function requireRole(role) {
  return (req, _res, next) => {
    authenticate(req, _res, (err) => {
      if (err) return next(err);
      if (!req.auth || req.auth.role !== role) {
        return next(new UnauthorizedError(`${role} token required`));
      }
      next();
    });
  };
}

const requireRider = requireRole("rider");
const requireDriver = requireRole("driver");
const requireAdmin = requireRole("admin");

module.exports = {
  signToken,
  authenticate,
  verifyToken,
  extractToken,
  requireRole,
  requireRider,
  requireDriver,
  requireAdmin,
};
