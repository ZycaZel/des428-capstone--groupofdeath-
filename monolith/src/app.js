// Assembles the Express app: security/observability middleware, the EJS view layer + browser-auth
// middleware, then every bounded context's JSON router, then the server-rendered web routers, then
// the 404 and central error handler. Exported (not started) so both src/server.js and the test
// suite can build/rebuild an app around whatever DB state they've set up. buildApp() deliberately
// does NOT start the outbox relay — that stays pure for tests; src/server.js starts it on real boot.
"use strict";

const path = require("node:path");
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const pinoHttp = require("pino-http");
const rateLimit = require("express-rate-limit");

const config = require("./config");
const logger = require("./logger");
const { requestId } = require("./middleware/requestId");
const { notFound, errorHandler } = require("./middleware/error");
const { getDb } = require("./db");
const pricingClient = require("./clients/pricing");
const { viewActor, flash, attachUnread } = require("./web/helpers");

// JSON API routers (the original six contexts + the enrichment modules).
const accountsRoutes = require("./modules/accounts/routes");
const driversRoutes = require("./modules/drivers/routes");
const ratingsRoutes = require("./modules/ratings/routes"); // POST /trips/:id/rating, /driver-rating
const paymentsRoutes = require("./modules/payments/routes");
const walletRoutes = require("./modules/wallet/routes");
const withdrawalsRoutes = require("./modules/withdrawals/routes");
const notificationsRoutes = require("./modules/notifications/routes");
const adminRoutes = require("./modules/admin/routes");
const internalRoutes = require("./internal/routes");
const { requireServiceToken } = require("./middleware/serviceAuth");

// Server-rendered web routers (the EJS UI).
const webRiderRoutes = require("./web/rider");
const webDriverRoutes = require("./web/driver");
const webAdminRoutes = require("./web/admin");
const webAuthRoutes = require("./web/auth");

function buildApp() {
  const app = express();

  app.disable("x-powered-by");
  // No reverse proxy in front of this container in the course setup, so `trust proxy` stays at
  // Express's default (off) — turning it on blindly would let a client spoof X-Forwarded-For and
  // bypass IP-based rate limiting.

  app.set("view engine", "ejs");
  app.set("views", path.join(__dirname, "..", "views"));

  // Request id first: everything after this — logs, error bodies — can carry it.
  app.use(requestId);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.id,
      customLogLevel: (_req, res, err) => {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        return "info";
      },
    })
  );

  app.use(helmet());
  app.use(cors());

  // Static assets (self-hosted CSS/JS — helmet's default CSP allows same-origin 'self', which is
  // why the views link a stylesheet instead of inlining styles).
  app.use(express.static(path.join(__dirname, "..", "public")));

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false })); // browser form bodies (built into express 4)
  app.use(cookieParser());
  app.use(viewActor); // non-throwing: verifies ride_token cookie/Bearer -> res.locals.actor|null
  app.use(flash); // reads + clears the one-shot ride_flash cookie -> res.locals.flash

  // Liveness/readiness are exempt from rate limiting.
  const limiter = rateLimit({
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use((req, res, next) => {
    if (req.path === "/health" || req.path === "/ready") return next();
    // Service-to-service calls (the Trips service settling trips, checking drivers) all arrive from
    // ONE container IP; limiting them like the public would throttle every rider at once.
    // /internal/ is unreachable from outside (nginx returns 404 for it).
    if (req.path.startsWith("/internal/")) return next();
    return limiter(req, res, next);
  });

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.get("/ready", (_req, res) => {
    try {
      getDb().prepare("SELECT 1").get();
      res.status(200).json({ status: "ok" });
    } catch (err) {
      logger.error({ err }, "readiness check failed");
      res.status(503).json({ status: "error", error: "database unavailable" });
    }
  });

  // JSON API.
  // /pricing/quote and /vehicle-types moved to the Pricing service (nginx routes them there).
  // The vehicle-class catalog many pages still read is cached from Pricing: try to load it before
  // any route runs (instant once loaded; refreshed in the background). If Pricing is down we carry
  // on anyway: only the routes that really need the catalog fail (503), so login, wallet,
  // withdrawals and the rest keep working. That containment is the point of the seam.
  app.use((req, _res, next) => {
    pricingClient.ensureCatalog().then(() => next(), () => next());
  });

  app.use(accountsRoutes);
  app.use(driversRoutes);
  app.use(ratingsRoutes); // trips + bidding routes moved to the Trips service (services/trips)
  app.use(paymentsRoutes);
  app.use(walletRoutes);
  app.use(withdrawalsRoutes);
  app.use(notificationsRoutes);
  app.use(adminRoutes);
  // Area B: nginx hides /internal/ from outside, AND every call must carry a trips-service token.
  app.use("/internal", requireServiceToken);
  app.use(internalRoutes); // service-to-service only (nginx blocks /internal/ from outside)

  // Server-rendered UI (mounted after the API; page routes are namespaced to avoid collisions).
  app.use(attachUnread); // nav unread-notification badge for browser actors
  app.use(webRiderRoutes);
  app.use(webDriverRoutes);
  app.use(webAdminRoutes);
  app.use(webAuthRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

module.exports = { buildApp };
