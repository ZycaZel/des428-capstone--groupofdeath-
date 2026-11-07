// Every setting the Trips service reads, in one place (same convention as the monolith).
"use strict";

const NODE_ENV = process.env.NODE_ENV || "development";

module.exports = Object.freeze({
  nodeEnv: NODE_ENV,
  port: Number(process.env.PORT || 3001),
  databaseUrl: process.env.DATABASE_URL,
  // Until Area B moves logins to Keycloak, Trips checks the monolith's own JWTs with the shared secret.
  jwtSecret: process.env.JWT_SECRET || "dev secret - do not use in production",
  // Area B: tokens come from Keycloak (RS256). Trips fetches the public keys from JWKS and checks
  // signature, expiry, issuer and audience itself. The issuer is the public address (localhost:8081)
  // because that is what Keycloak writes into every token; the JWKS URL is the Docker-network address.
  keycloak: Object.freeze({
    issuer: process.env.KEYCLOAK_ISSUER || "http://localhost:8081/realms/bangkok-ride",
    jwksUrl: process.env.KEYCLOAK_JWKS_URL || "http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/certs",
    audience: process.env.KEYCLOAK_AUDIENCE || "trips-api",
  }),
  // TEMPORARY (strangler fig): also accept the monolith's old HS256 logins until the monolith signs
  // users in through Keycloak. Off by default; removed when Area B step 3 lands.
  acceptLegacyHs256: process.env.ACCEPT_LEGACY_HS256 === "true",
  // Area B: Trips' own identity in Keycloak (client "trips-service") for calls to Pricing.
  // Area B: who may call Trips /internal/* (service tokens only).
  internalAllowedCallers: (process.env.INTERNAL_ALLOWED_CALLERS || "monolith").split(",").map((c) => c.trim()),
  serviceClient: Object.freeze({
    tokenUrl: process.env.KEYCLOAK_TOKEN_URL || "http://localhost:8081/realms/bangkok-ride/protocol/openid-connect/token",
    clientId: process.env.KEYCLOAK_CLIENT_ID || "trips-service",
    clientSecret: process.env.TRIPS_CLIENT_SECRET || "",
  }),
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
