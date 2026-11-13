// Browser auth pages for riders and drivers: login, register, logout. Each POST calls the SAME
// accountsService / driversService the JSON API uses, then stores the returned JWT in the httpOnly
// ride_token cookie and PRG-redirects. (Admin login POST is content-negotiated in the admin
// module; its GET page lives in web/admin.js.)
"use strict";

const express = require("express");
const accountsService = require("../modules/accounts/service");
const driversService = require("../modules/drivers/service");
const vehiclesService = require("../modules/vehicles/service");
const { setAuthCookie, clearAuthCookie, flashRedirect } = require("./helpers");
const keycloak = require("../clients/keycloak");
const { REFRESH_COOKIE } = require("../middleware/auth");

const router = express.Router();

function safeNext(raw, fallback) {
  // Only allow same-origin relative paths as a post-login redirect target.
  if (typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//")) return raw;
  return fallback;
}

// ---- Rider ----
router.get("/login", (req, res) => {
  res.render("login", { title: "Sign in", next: safeNext(req.query.next, "/my/trips") });
});

router.post("/login", async (req, res, next) => {
  try {
    const tokens = await accountsService.login({
      email: req.body.email,
      password: req.body.password,
    });
    setAuthCookie(res, tokens);
    return flashRedirect(res, safeNext(req.body.next, "/my/trips"), {
      type: "success",
      message: "Signed in",
    });
  } catch {
    return flashRedirect(res, "/login", { type: "error", message: "Invalid email or password" });
  }
});

router.get("/register", (_req, res) => {
  res.render("register", { title: "Create a rider account" });
});

router.post("/register", async (req, res) => {
  const { email, password, name, phone } = req.body;
  if (!email || !password || password.length < 8 || !name) {
    return flashRedirect(res, "/register", {
      type: "error",
      message: "Email, name, and a password of at least 8 characters are required",
    });
  }
  try {
    await accountsService.register({ email, password, name, phone: phone || undefined });
    const tokens = await accountsService.login({ email, password });
    setAuthCookie(res, tokens);
    return flashRedirect(res, "/my/trips", { type: "success", message: "Welcome to Bangkok Ride" });
  } catch (err) {
    return flashRedirect(res, "/register", { type: "error", message: err.message });
  }
});

router.post("/logout", async (req, res) => {
  // Area B: end the Keycloak session too, so the refresh token is dead after sign-out (best effort).
  const refresh = req.cookies ? req.cookies[REFRESH_COOKIE] : undefined;
  if (refresh) await keycloak.logout(refresh).catch(() => {});
  clearAuthCookie(res);
  return flashRedirect(res, "/", { type: "success", message: "Signed out" });
});

// ---- Driver ----
router.get("/driver/login", (req, res) => {
  res.render("driver_login", { title: "Driver sign in", next: safeNext(req.query.next, "/driver") });
});

router.post("/driver/login", async (req, res) => {
  try {
    const tokens = await driversService.login({
      email: req.body.email,
      password: req.body.password,
    });
    setAuthCookie(res, tokens);
    return flashRedirect(res, safeNext(req.body.next, "/driver"), {
      type: "success",
      message: "Signed in",
    });
  } catch {
    return flashRedirect(res, "/driver/login", {
      type: "error",
      message: "Invalid email or password",
    });
  }
});

router.get("/driver/register", (_req, res) => {
  res.render("driver_register", {
    title: "Become a driver",
    vehicleTypes: vehiclesService.list(),
  });
});

router.post("/driver/register", async (req, res) => {
  const { email, password, name, vehicle_plate, vehicle_model, vehicle_type } = req.body;
  if (!email || !password || password.length < 8 || !name || !vehicle_plate || !vehicle_model) {
    return flashRedirect(res, "/driver/register", {
      type: "error",
      message: "All fields and a password of at least 8 characters are required",
    });
  }
  try {
    await driversService.register({ email, password, name, vehicle_plate, vehicle_model, vehicle_type });
    const tokens = await driversService.login({ email, password });
    setAuthCookie(res, tokens);
    return flashRedirect(res, "/driver/documents", {
      type: "success",
      message: "Account created — upload your documents to get approved",
    });
  } catch (err) {
    return flashRedirect(res, "/driver/register", { type: "error", message: err.message });
  }
});

module.exports = router;
