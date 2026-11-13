// Central environment configuration. Every module reads settings from here — nothing else in
// the codebase touches process.env directly, so the whole config surface is grep-able in one file.
"use strict";

const path = require("node:path");

const NODE_ENV = process.env.NODE_ENV || "development";

const config = Object.freeze({
  nodeEnv: NODE_ENV,
  isTest: NODE_ENV === "test",
  port: parseInt(process.env.PORT, 10) || 8080,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "12h",
  dbPath:
    process.env.DB_PATH ||
    (NODE_ENV === "test" ? ":memory:" : path.join(__dirname, "..", "data", "bangkok-ride.db")),
  logLevel: process.env.LOG_LEVEL || (NODE_ENV === "test" ? "silent" : "info"),
  bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS, 10) || 10,
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60_000,
  rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX, 10) || 300,
  // Platform take on each completed fare, as a percentage. The driver is credited the remainder
  // (fare * (1 - pct/100)) via the wallet ledger inside the completion transaction.
  platformCommissionPct: parseInt(process.env.PLATFORM_COMMISSION_PCT, 10) || 20,
  // The outbox relay polls the `events` table on this interval when running. It is NEVER started
  // by buildApp() (kept pure for tests); src/server.js starts it only when relayAutostart is true.
  relayIntervalMs: parseInt(process.env.RELAY_INTERVAL_MS, 10) || 1000,
  relayAutostart:
    process.env.RELAY_AUTOSTART != null
      ? process.env.RELAY_AUTOSTART === "true"
      : NODE_ENV !== "test",
  // httpOnly cookie the EJS UI stores its JWT in. The JSON API is unaffected — it still uses
  // Authorization: Bearer. authenticate() reads Bearer first, this cookie second.
  cookieName: process.env.COOKIE_NAME || "ride_token",
  // Area B: Secure cookies are only sent back over HTTPS. Default: Secure in production (behind TLS).
  // docker-compose serves plain http, so it sets COOKIE_SECURE=false; set it to true behind TLS.
  cookieSecure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === "true" : NODE_ENV === "production",
  // Pricing is no longer a module in this process: it is its own service (services/pricing),
  // reached over HTTP. These say where it is and how long we wait for it.
  pricingUrl: process.env.PRICING_URL || "http://localhost:3003",
  pricingTimeoutMs: parseInt(process.env.PRICING_TIMEOUT_MS, 10) || 2000,
  // Area B: the monolith's own identity in Keycloak (client "monolith"), for service-to-service calls.
  keycloakTokenUrl:
    process.env.KEYCLOAK_TOKEN_URL || "http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/token",
  keycloakClientId: process.env.KEYCLOAK_CLIENT_ID || "monolith",
  keycloakClientSecret: process.env.KEYCLOAK_CLIENT_SECRET || "",
  keycloakIssuer: process.env.KEYCLOAK_ISSUER || "http://localhost:8081/realms/bangkok-ride",
  keycloakJwksUrl:
    process.env.KEYCLOAK_JWKS_URL || "http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/certs",
  keycloakAdminUrl: process.env.KEYCLOAK_ADMIN_URL || "http://localhost:8081/admin/realms/bangkok-ride",
  keycloakTimeoutMs: parseInt(process.env.KEYCLOAK_TIMEOUT_MS, 10) || 3000,
  // Area B: who may call /internal/* (service tokens only, aud=monolith-api).
  internalAudience: process.env.INTERNAL_AUDIENCE || "monolith-api",
  internalAllowedCallers: (process.env.INTERNAL_ALLOWED_CALLERS || "trips-service").split(",").map((c) => c.trim()),
  // Trips (+ bidding, scheduled rides) is its own service too (services/trips).
  tripsUrl: process.env.TRIPS_URL || "http://localhost:3001",
  tripsTimeoutMs: parseInt(process.env.TRIPS_TIMEOUT_MS, 10) || 5000,
  // Area D: fault switches on /internal/settlements for the failure demo (off unless "true").
  enableFaultSwitches: process.env.ENABLE_FAULT_SWITCHES === "true",
  // Area C: trip events arrive from RabbitMQ (src/consumers/tripEvents.js). Like the relay, the
  // consumer is never started in tests unless asked for.
  rabbitmqUrl: process.env.RABBITMQ_URL || "amqp://guest:guest@localhost:5672",
  consumerAutostart:
    process.env.CONSUMER_AUTOSTART != null
      ? process.env.CONSUMER_AUTOSTART === "true"
      : NODE_ENV !== "test",
  // The vehicle-class + zone catalog is tiny reference data; we cache it and refresh it this often.
  catalogRefreshMs: parseInt(process.env.CATALOG_REFRESH_MS, 10) || 60_000,
});

module.exports = config;
