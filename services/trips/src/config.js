// Every setting the Trips service reads, in one place (same convention as the monolith).
"use strict";

const NODE_ENV = process.env.NODE_ENV || "development";

module.exports = Object.freeze({
  nodeEnv: NODE_ENV,
  port: Number(process.env.PORT || 3001),
  databaseUrl: process.env.DATABASE_URL,
  // Until Area B moves logins to Keycloak, Trips checks the monolith's own JWTs with the shared secret.
  jwtSecret: process.env.JWT_SECRET || "dev secret - do not use in production",
  pricingUrl: process.env.PRICING_URL || "http://localhost:3003",
  monolithUrl: process.env.MONOLITH_URL || "http://localhost:8080",
  httpTimeoutMs: Number(process.env.HTTP_TIMEOUT_MS || 2000),
  firstTripId: 7001, // same deterministic first id as the monolith
  schedulerIntervalMs: Number(process.env.SCHEDULER_INTERVAL_MS || 1000),
  schedulerAutostart:
    process.env.SCHEDULER_AUTOSTART != null ? process.env.SCHEDULER_AUTOSTART === "true" : NODE_ENV !== "test",
  // Lets the end-to-end tests wipe this service's tables between files. NEVER on in production.
  enableTestReset: process.env.ENABLE_TEST_RESET === "true",
});
