// Area B: the monolith's /internal/* API (settlements, refunds, cancellations, events, driver checks)
// moves money, so "only reachable inside the Docker network" is not enough: network is not identity.
// Every call must carry a Keycloak SERVICE token that this code checks itself:
//   signature (JWKS) + exp + iss + aud=monolith-api        -> otherwise 401
//   no ride_id claim (a user's token may never call this)  -> otherwise 403
//   azp is an allowed caller (trips-service)               -> otherwise 403
"use strict";

const { createRemoteJWKSet, jwtVerify } = require("jose");
const config = require("../config");
const errors = require("./error");

const jwks = createRemoteJWKSet(new URL(config.keycloakJwksUrl), {
  timeoutDuration: config.keycloakTimeoutMs,
  cooldownDuration: 30_000,
});

function deny(res, next, status, message) {
  if (status === 401) return next(new errors.UnauthorizedError(message));
  if (errors.ForbiddenError) return next(new errors.ForbiddenError(message));
  return res.status(403).json({ error: message });
}

function requireServiceToken(req, res, next) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ") === false) return deny(res, next, 401, "service token required");
  jwtVerify(header.slice("Bearer ".length).trim(), jwks, {
    algorithms: ["RS256"],
    issuer: config.keycloakIssuer,
    audience: config.internalAudience,
  }).then(
    ({ payload }) => {
      if (Object.prototype.hasOwnProperty.call(payload, "ride_id")) {
        return deny(res, next, 403, "user tokens may not call the internal API");
      }
      if (config.internalAllowedCallers.includes(payload.azp) === false) {
        return deny(res, next, 403, `caller ${payload.azp} is not allowed`);
      }
      req.caller = payload.azp;
      next();
    },
    (err) => deny(res, next, 401, `invalid service token: ${err.code || err.message}`)
  );
}

module.exports = { requireServiceToken };
