// Area B: the monolith no longer signs its own tokens. Users sign in through Keycloak (realm bangkok-ride):
// the monolith checks the password it already stores, then asks Keycloak for the user's tokens and hands
// them back. Every request is checked against Keycloak's public keys (JWKS): signature, exp, iss, and
// azp = "monolith" (a token issued to OUR client). The ride_id + role claims become req.auth = { sub, role }.
//
// Browsers carry the access token (5 minutes) in the httpOnly ride_token cookie and the refresh token in
// ride_token_refresh. When the access token has expired, we refresh it here, transparently, and reset both
// cookies. API and mobile clients send "Authorization: Bearer" and use POST /auth/refresh themselves.
"use strict";

const { createRemoteJWKSet, jwtVerify } = require("jose");
const config = require("../config");
const keycloak = require("../clients/keycloak");
const { UnauthorizedError } = require("./error");

const jwks = createRemoteJWKSet(new URL(config.keycloakJwksUrl), {
  timeoutDuration: config.keycloakTimeoutMs,
  cooldownDuration: 30_000,
});
const ROLES = new Set(["rider", "driver", "admin"]);
const REFRESH_COOKIE = `${config.cookieName}_refresh`;

function cookieOptions(maxAgeSeconds) {
  const base = { httpOnly: true, sameSite: "lax", secure: config.nodeEnv === "production", path: "/" };
  return maxAgeSeconds ? { ...base, maxAge: maxAgeSeconds * 1000 } : base;
}

// Both cookies live as long as the Keycloak session (the refresh token's lifetime).
function writeSessionCookies(res, tokens) {
  const life = tokens.refresh_expires_in || tokens.expires_in || 1800;
  res.cookie(config.cookieName, tokens.token, cookieOptions(life));
  if (tokens.refresh_token) res.cookie(REFRESH_COOKIE, tokens.refresh_token, cookieOptions(life));
}

function clearSessionCookies(res) {
  res.clearCookie(config.cookieName, cookieOptions());
  res.clearCookie(REFRESH_COOKIE, cookieOptions());
}

// Returns the raw token string from the Bearer header (preferred) or the cookie, or null.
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

async function verifyAccessToken(token) {
  const { payload } = await jwtVerify(token, jwks, { algorithms: ["RS256"], issuer: config.keycloakIssuer });
  if (payload.azp !== config.keycloakClientId) throw new Error("token was not issued to this application");
  const id = Number(payload.ride_id);
  if (Number.isInteger(id) === false || id <= 0) throw new Error("token has no ride_id claim");
  if (ROLES.has(payload.role) === false) throw new Error("token has no valid role claim");
  return { sub: id, role: payload.role, email: payload.email, kcSub: payload.sub };
}

// Verifies once per request (cached on req), refreshing an expired browser session when it can.
async function resolveActor(req, res) {
  if (req.authResult !== undefined) return req.authResult;
  const token = extractToken(req);
  let result = { actor: null, error: "missing bearer token" };
  if (token !== null) {
    try {
      result = { actor: await verifyAccessToken(token), error: null };
    } catch (err) {
      result = { actor: null, error: `invalid token: ${err.code || err.message}` };
      const refresh = req.cookies ? req.cookies[REFRESH_COOKIE] : undefined;
      const fromCookie = (req.headers.authorization || "").startsWith("Bearer ") === false;
      if (err.code === "ERR_JWT_EXPIRED" && refresh && fromCookie && res) {
        try {
          const tokens = await keycloak.refreshGrant(refresh);
          writeSessionCookies(res, tokens);
          req.cookies[config.cookieName] = tokens.token; // later code (e.g. calls to Trips) uses the new one
          result = { actor: await verifyAccessToken(tokens.token), error: null };
        } catch {
          clearSessionCookies(res);
        }
      }
    }
  }
  req.authResult = result;
  return result;
}

function authenticate(req, res, next) {
  resolveActor(req, res)
    .then((r) => {
      if (r.actor === null) return next(new UnauthorizedError(r.error));
      req.auth = r.actor;
      next();
    })
    .catch(next);
}

function requireRole(role) {
  return (req, res, next) => {
    authenticate(req, res, (err) => {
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
  REFRESH_COOKIE,
  writeSessionCookies,
  clearSessionCookies,
  resolveActor,
  authenticate,
  extractToken,
  requireRole,
  requireRider,
  requireDriver,
  requireAdmin,
};
