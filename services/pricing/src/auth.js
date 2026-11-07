// Area B: Pricing checks every call to its /internal API ITSELF.
//
// /internal/locate and /internal/fare decide what a rider is charged, so only another SERVICE
// (the monolith or Trips, each signed in to Keycloak as itself with client credentials) may call them.
// For every request: signature (JWKS) + exp + iss + aud=pricing-api  -> otherwise 401,
// and the caller must be a known service, not a user                 -> otherwise 403.
// The public routes (/pricing/quote, /vehicle-types) stay open: read-only, no personal data.
"use strict";

const { createRemoteJWKSet, jwtVerify } = require("jose");

const ISSUER = process.env.KEYCLOAK_ISSUER || "http://localhost:8081/realms/bangkok-ride";
const JWKS_URL = process.env.KEYCLOAK_JWKS_URL || `${ISSUER}/protocol/openid-connect/certs`;
const AUDIENCE = process.env.KEYCLOAK_AUDIENCE || "pricing-api";
const ALLOWED_CALLERS = new Set(
  (process.env.ALLOWED_CALLERS || "monolith,trips-service").split(",").map((s) => s.trim()).filter(Boolean)
);

const jwks = createRemoteJWKSet(new URL(JWKS_URL), { timeoutDuration: 2000, cooldownDuration: 30_000 });

function requireServiceToken(req, res, next) {
  const header = req.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const deny = (status, error) => res.status(status).json({ error, requestId: req.id });
  if (!token) return deny(401, "missing bearer token");

  jwtVerify(token, jwks, { algorithms: ["RS256"], issuer: ISSUER, audience: AUDIENCE })
    .then(({ payload }) => {
      // A user's login token from the monolith client ALSO carries aud=pricing-api, so the audience
      // alone is not enough: a service token has no ride_id and names a known client in azp.
      if (payload.ride_id !== undefined || !ALLOWED_CALLERS.has(payload.azp)) {
        return deny(403, "service token required");
      }
      req.caller = payload.azp;
      next();
    })
    .catch((err) => deny(401, `invalid token: ${err.code || err.message}`));
}

module.exports = { requireServiceToken };
