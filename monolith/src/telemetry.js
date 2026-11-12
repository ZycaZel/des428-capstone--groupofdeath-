// Area E: OpenTelemetry tracing bootstrap for the monolith.
//
// Loaded with `node --require ./src/telemetry.js src/server.js` (see Dockerfile) - same reason
// as services/pricing and services/trips: instrumentation has to patch modules before server.js
// ever requires them, or there is nothing left to patch.
//
// What each instrumentation watches:
//   http    - one span per incoming request (the root span of a trace, unless the request
//             arrived already carrying a "traceparent" header - see undici below). ALSO covers
//             one outgoing call: middleware/auth.js verifies every incoming token against
//             Keycloak's JWKS via jose's createRemoteJWKSet, which - confirmed by reading
//             jose@5.9.6's own source, not assumed - calls node:http/https directly, not fetch.
//   express - adds the matched route onto that span, instead of just the raw path.
//   undici  - every call the monolith's OWN clients make - Trips (clients/trips.js:50),
//             Pricing (clients/pricing.js:41), and Keycloak for tokens and the admin API
//             (clients/serviceToken.js:14, clients/keycloak.js:23+72) - uses the global fetch(),
//             which Node implements on undici, not the legacy http module; instrumentation-http
//             alone would never see these. This is also the ONE instrumentation that makes a
//             trace cross a seam: on every outgoing fetch it writes a W3C "traceparent" header
//             carrying this request's trace id; the far side's instrumentation-http reads that
//             header back out and makes its own span a CHILD of this trace instead of starting a
//             new one. Added here, this closes the last gap: a request starting at the
//             monolith's web UI that calls Trips (seam 1), which calls Pricing (seam 2), now
//             shows up as ONE trace across all three services.
//
// Deliberately NOT instrumented: the monolith's database. It uses better-sqlite3 (synchronous,
// native bindings), not Postgres like Trips/Pricing - there is no actively maintained OTel
// instrumentation for better-sqlite3, so its queries stay invisible in traces. A real, known
// limitation (see ADR 006), not an oversight.
//
// NOT loaded by the test image (monolith/Dockerfile's test stage runs plain "npm test"), so
// monolith-test is unaffected by any of this.
"use strict";

const { NodeSDK } = require("@opentelemetry/sdk-node");
const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
const { PrometheusExporter } = require("@opentelemetry/exporter-prometheus");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
const { ExpressInstrumentation } = require("@opentelemetry/instrumentation-express");
const { UndiciInstrumentation } = require("@opentelemetry/instrumentation-undici");
const { Resource } = require("@opentelemetry/resources");

// "monolith" here (not "bangkok-ride", which is what the pino logger's `base.service` field
// still says) so Jaeger's service list uses the same short names as "trips" and "pricing".
const resource = new Resource({ "service.name": "monolith" });

// Docker's healthcheck hits /health every 10s (monolith/Dockerfile) - NOT /ready, which nothing
// in this stack polls automatically. Ignoring both: /health because it is the actual noisy one,
// /ready because it is harmless to skip too and nothing should depend on it being traced.
const IGNORED_PATHS = new Set(["/health", "/ready"]);

// Area E step 5: Prometheus metrics - same wiring and same accepted-risk reasoning as
// services/pricing/src/telemetry.js (see that file's comment, and ADR 006). :9464 is only
// `expose`d to the Docker network, never published.
const metricReader = new PrometheusExporter({ port: 9464, host: "0.0.0.0" });

const sdk = new NodeSDK({
  resource,
  traceExporter: new OTLPTraceExporter({
    // jaeger:4318 is the OTLP/HTTP receiver added in Area E step 1 (docker-compose.yml).
    url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || "http://jaeger:4318/v1/traces",
  }),
  metricReader,
  instrumentations: [
    new HttpInstrumentation({
      ignoreIncomingRequestHook: (request) => IGNORED_PATHS.has(request.url),
    }),
    new ExpressInstrumentation(),
    new UndiciInstrumentation(),
  ],
});

sdk.start();

// Flush any span still buffered in memory before the process exits, so the last request before
// a SIGTERM (e.g. `docker compose down`) isn't silently dropped.
process.on("SIGTERM", () => {
  sdk.shutdown().catch(() => {});
});
