// Web (EJS UI) glue. The browser carries the SAME JWT the JSON API uses, in an httpOnly cookie.
// These helpers verify it without throwing (viewActor), surface one-shot flash messages (flash),
// and give page handlers a Post/Redirect/Get primitive (flashRedirect) and a redirect-to-login
// gate (requireActor). Every page handler calls the same service functions as the JSON API — the
// UI adds no business logic of its own.
"use strict";

const config = require("../config");
const { resolveActor, writeSessionCookies, clearSessionCookies } = require("../middleware/auth");
const notificationsService = require("../modules/notifications/service");

const FLASH_COOKIE = "ride_flash";

const LOGIN_PATH = { rider: "/login", driver: "/driver/login", admin: "/admin/login" };

function baseCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: config.nodeEnv === "production",
    path: "/",
  };
}

// Area B: a session is now two cookies (Keycloak access token + refresh token), see middleware/auth.js.
function setAuthCookie(res, tokens) {
  writeSessionCookies(res, typeof tokens === "string" ? { token: tokens } : tokens);
}

function clearAuthCookie(res) {
  clearSessionCookies(res);
}

// Non-throwing: verifies the cookie/Bearer token and puts {role, sub, email} on res.locals.actor,
// or null. Safe to mount app-wide — it only reads and sets res.locals, never blocks a request.
function viewActor(req, res, next) {
  // Area B: same Keycloak check as the API (and refreshes an expired browser session), never blocks.
  resolveActor(req, res).then(
    (r) => { res.locals.actor = r.actor; next(); },
    () => { res.locals.actor = null; next(); }
  );
}

// Reads and clears the one-shot flash cookie, exposing it as res.locals.flash.
function flash(req, res, next) {
  let parsed = null;
  const raw = req.cookies ? req.cookies[FLASH_COOKIE] : null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    res.clearCookie(FLASH_COOKIE, { ...baseCookieOptions(), httpOnly: false });
  }
  res.locals.flash = parsed;
  next();
}

// Web-only: the unread-notification badge count for the nav. Cheap single query, and only when a
// browser actor is present.
function attachUnread(req, res, next) {
  res.locals.unreadCount =
    res.locals.actor && res.locals.actor.role && res.locals.actor.sub
      ? notificationsService.unreadCount(res.locals.actor.role, res.locals.actor.sub)
      : 0;
  next();
}

function setFlash(res, flashObj) {
  res.cookie(FLASH_COOKIE, JSON.stringify(flashObj), {
    ...baseCookieOptions(),
    httpOnly: false,
    maxAge: 15_000,
  });
}

// Post/Redirect/Get: 303 so the browser re-GETs the target and a refresh never re-submits.
function flashRedirect(res, to, flashObj) {
  if (flashObj) setFlash(res, flashObj);
  res.redirect(303, to);
}

// Web gate: if no actor (or wrong role), redirect to the role's login page instead of a JSON 401.
function requireActor(role) {
  return (req, res, next) => {
    const actor = res.locals.actor;
    if (!actor || actor.role !== role) {
      const nextParam = encodeURIComponent(req.originalUrl);
      return res.redirect(303, `${LOGIN_PATH[role]}?next=${nextParam}`);
    }
    // Mirror req.auth so page handlers can reuse the same service calls as the API.
    req.auth = actor;
    next();
  };
}

// Web gate that accepts ANY authenticated actor (used by the shared notifications page).
function requireAnyActor(req, res, next) {
  const actor = res.locals.actor;
  if (!actor) {
    const nextParam = encodeURIComponent(req.originalUrl);
    return res.redirect(303, `/login?next=${nextParam}`);
  }
  req.auth = actor;
  next();
}

function isApiRequest(req) {
  const header = req.headers.authorization;
  return Boolean(header && header.startsWith("Bearer "));
}

// Login endpoints have no prior auth, so distinguish API (JSON body) from browser (form body).
function wantsJson(req) {
  return isApiRequest(req) || req.is("application/json") === "application/json";
}

module.exports = {
  viewActor,
  flash,
  attachUnread,
  setAuthCookie,
  clearAuthCookie,
  setFlash,
  flashRedirect,
  requireActor,
  requireAnyActor,
  isApiRequest,
  wantsJson,
  LOGIN_PATH,
};
