// The Trips service checks every token ITSELF (it does not trust the gateway or the monolith).
//
// Area B: tokens are issued by Keycloak (realm bangkok-ride) and signed with RS256.
// For every request we check, in this order:
//   1. signature  - against the realm's public keys, fetched from JWKS (no shared secret here)
//   2. exp        - expired tokens are refused
//   3. iss        - the token must come from OUR realm
//   4. aud        - the token must be meant for "trips-api" (a Pricing-only token is refused)
// Any failure -> 401. The token's ride_id + role claims become req.auth = { sub, role } so the rest
// of the service (assertParticipant, listTrips, ...) keeps working unchanged.
"use strict";

const jwt = require("jsonwebtoken");
const { createRemoteJWKSet, jwtVerify, decodeProtectedHeader } = require("jose");
const config = require("./config");
const { UnauthorizedError } = require("./errors");

// Keys are fetched on first use and cached; a token signed with an unknown key id triggers a refetch
// (at most every 30 s), so Keycloak can rotate keys without restarting this service.
const jwks = createRemoteJWKSet(new URL(config.keycloak.jwksUrl), {
  timeoutDuration: config.httpTimeoutMs,
  cooldownDuration: 30_000,
});

const ROLES = new Set(["rider", "driver", "admin"]);

async function verifyKeycloakToken(token) {
  const { payload } = await jwtVerify(token, jwks, {
    algorithms: ["RS256"],          // never accept "none" or a symmetric algorithm here
    issuer: config.keycloak.issuer,
    audience: config.keycloak.audience,
  });
  const id = Number(payload.ride_id);
  if (!Number.isInteger(id) || id <= 0) throw new Error("token has no ride_id claim");
  if (!ROLES.has(payload.role)) throw new Error("token has no valid role claim");
  // sub = the monolith's numeric id (what every table stores); kcSub = Keycloak's own user id.
  return { sub: id, role: payload.role, email: payload.email, kcSub: payload.sub };
}

// TEMPORARY: the monolith's old HS256 tokens, only while ACCEPT_LEGACY_HS256=true.
function verifyLegacyToken(token) {
  return jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
}

async function authenticate(req, _res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return next(new UnauthorizedError("missing bearer token"));
  try {
    const { alg } = decodeProtectedHeader(token);
    req.auth = alg === "HS256" && config.acceptLegacyHs256
      ? verifyLegacyToken(token)
      : await verifyKeycloakToken(token);
    next();
  } catch (err) {
    next(new UnauthorizedError(`invalid token: ${err.code || err.message}`));
  }
}

function requireRole(role) {
  return (req, res, next) =>
    authenticate(req, res, (err) => {
      if (err) return next(err);
      // Kept as 401 to match the monolith's existing convention (see monolith/README.md).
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
