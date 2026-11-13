// Area B: the monolith's ONLY door to Keycloak (realm bangkok-ride).
//   passwordGrant / refreshGrant / logout  - a user's session: tokens now come from Keycloak, not from us
//   upsertUser - a newly registered rider or driver gets a Keycloak account (ride_id + ride_role),
//                created through the Admin API by the monolith's own service account (manage-users only)
"use strict";

const config = require("../config");
const logger = require("../logger");
const { AppError, ConflictError, UnauthorizedError } = require("../middleware/error");
const { createServiceTokenSource } = require("./serviceToken");

const adminToken = createServiceTokenSource({
  tokenUrl: config.keycloakTokenUrl,
  clientId: config.keycloakClientId,
  clientSecret: config.keycloakClientSecret,
  timeoutMs: config.keycloakTimeoutMs,
});

const unavailable = () => new AppError(503, "identity service unavailable");

async function postForm(url, form) {
  try {
    return await fetch(url, {
      method: "POST",
      body: new URLSearchParams({ client_id: config.keycloakClientId, client_secret: config.keycloakClientSecret, ...form }),
      signal: AbortSignal.timeout(config.keycloakTimeoutMs),
    });
  } catch (err) {
    logger.error({ err: err.message }, "keycloak unreachable");
    throw unavailable();
  }
}

async function tokenRequest(form, refusedMessage) {
  const res = await postForm(config.keycloakTokenUrl, form);
  const json = await res.json().catch(() => ({}));
  if (res.ok && json.access_token) {
    return {
      token: json.access_token,
      refresh_token: json.refresh_token,
      expires_in: json.expires_in,
      refresh_expires_in: json.refresh_expires_in,
    };
  }
  if (res.status === 400 || res.status === 401) throw new UnauthorizedError(refusedMessage);
  logger.error({ status: res.status, error: json.error }, "keycloak token endpoint error");
  throw unavailable();
}

const passwordGrant = (email, password) =>
  tokenRequest({ grant_type: "password", username: email, password }, "invalid email or password");

const refreshGrant = (refreshToken) =>
  tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }, "session expired, please sign in again");

// Ends the Keycloak session too, so the refresh token cannot be used again after sign-out.
async function logout(refreshToken) {
  const res = await postForm(config.keycloakTokenUrl.replace(/\/token$/, "/logout"), { refresh_token: refreshToken });
  if (res.ok === false) logger.warn({ status: res.status }, "keycloak logout failed");
}

async function adminCall(method, path, body, retried = false) {
  let token;
  try {
    token = await adminToken();
  } catch (err) {
    logger.error({ err: err.message }, "could not get an admin token from Keycloak");
    throw unavailable();
  }
  let res;
  try {
    res = await fetch(config.keycloakAdminUrl + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(config.keycloakTimeoutMs),
    });
  } catch (err) {
    logger.error({ err: err.message, path }, "keycloak admin API unreachable");
    throw unavailable();
  }
  if (res.status === 401 && retried === false) {
    adminToken.invalidate();
    return adminCall(method, path, body, true);
  }
  return res;
}

async function upsertUser({ email, password, name, rideId, role }) {
  const words = String(name || email).trim().split(/\s+/);
  const user = {
    username: email,
    email,
    enabled: true,
    emailVerified: true,
    firstName: words[0],
    lastName: words.slice(1).join(" ") || words[0],
    attributes: { ride_id: [String(rideId)], ride_role: [role] },
  };
  const credential = { type: "password", value: password, temporary: false };

  let res = await adminCall("POST", "/users", { ...user, credentials: [credential] });
  if (res.status === 409) {
    // The email already has a Keycloak account. Only an account of the SAME kind may be brought in line
    // (that happens after a local database reset). Never overwrite a rider with a driver or the other way:
    // that would let anyone take over another person's account by registering their email.
    const found = await (await adminCall("GET", `/users?exact=true&username=${encodeURIComponent(email)}`)).json();
    const existing = Array.isArray(found) ? found[0] : undefined;
    const existingRole = existing && existing.attributes && existing.attributes.ride_role ? existing.attributes.ride_role[0] : undefined;
    if (existing === undefined || existingRole !== role) {
      throw new ConflictError(`email ${email} is already used by another account`);
    }
    res = await adminCall("PUT", `/users/${existing.id}`, user);
    if (res.ok) res = await adminCall("PUT", `/users/${existing.id}/reset-password`, credential);
  }
  if (res.ok === false) {
    logger.error({ status: res.status }, "keycloak could not create the user");
    throw unavailable();
  }
}

module.exports = { passwordGrant, refreshGrant, logout, upsertUser };
