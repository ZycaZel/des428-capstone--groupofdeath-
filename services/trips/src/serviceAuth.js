// Area B: Trips' /internal/* API (trip reads for payments/ratings/admin, the scheduler, the test reset)
// is hidden by nginx, but network is not identity: every call must carry a Keycloak SERVICE token
// that this code checks itself.
//   signature (JWKS) + exp + iss + aud=trips-api           -> otherwise 401
//   no ride_id claim (a user's token may never call this)  -> otherwise 403
//   azp is an allowed caller (monolith)                    -> otherwise 403
"use strict";

const { createRemoteJWKSet, jwtVerify } = require("jose");
const config = require("./config");

const jwks = createRemoteJWKSet(new URL(config.keycloak.jwksUrl), { cooldownDuration: 30_000 });

const deny = (res, status, message) => res.status(status).json({ error: message });

function requireServiceToken(req, res, next) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ") === false) return deny(res, 401, "service token required");
  jwtVerify(header.slice("Bearer ".length).trim(), jwks, {
    algorithms: ["RS256"],
    issuer: config.keycloak.issuer,
    audience: config.keycloak.audience,
  }).then(
    ({ payload }) => {
      if (Object.prototype.hasOwnProperty.call(payload, "ride_id")) {
        return deny(res, 403, "user tokens may not call the internal API");
      }
      if (config.internalAllowedCallers.includes(payload.azp) === false) {
        return deny(res, 403, `caller ${payload.azp} is not allowed`);
      }
      req.caller = payload.azp;
      next();
    },
    (err) => deny(res, 401, `invalid service token: ${err.code || err.message}`)
  );
}

module.exports = { requireServiceToken };
