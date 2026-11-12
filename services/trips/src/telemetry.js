// Area E: OpenTelemetry tracing bootstrap for the Trips service.
//
// Loaded with `node --require ./src/telemetry.js src/server.js` (see Dockerfile) - same reason
// as services/pricing/src/telemetry.js: instrumentation has to patch http/express/pg/undici
// before server.js ever requires them, or there is nothing left to patch.
//
// What each instrumentation watches:
//   http    - one span per incoming request (the root span of a trace, unless the request
//             arrived already carrying a "traceparent" header - see undici below).
//   express - adds the matched route onto that span, instead of just the raw path.
//   pg      - one child span per Postgres query.
//   undici  - Trips calls Pricing and the monolith with the global fetch() (src/clients/http.js),
//             which Node implements on top of undici, NOT the legacy http module -
//             instrumentation-http alone would never see these outgoing calls. This is also the
//             ONE instrumentation that makes a trace cross a seam: on every outgoing fetch it
//             writes a W3C "traceparent" header carrying this request's trace id; the far side's
//             instrumentation-http reads that header back out and makes its own span a CHILD of
//             this trace instead of starting a new one. That single header is what turns three
//             separate traces (Trips, Pricing, the monolith) into one trace that follows a
//             request across the seam.
//
// NOT loaded by the test image (services/trips/Dockerfile's test stage runs plain "npm test"),
// so trips-test is unaffected by any of this.
"use strict";

const { NodeSDK } = require("@opentelemetry/sdk-node");
const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
const { ExpressInstrumentation } = require("@opentelemetry/instrumentation-express");
const { PgInstrumentation } = require("@opentelemetry/instrumentation-pg");
const { UndiciInstrumentation } = require("@opentelemetry/instrumentation-undici");
const { Resource } = require("@opentelemetry/resources");

const resource = new Resource({ "service.name": "trips" });

const sdk = new NodeSDK({
  resource,
  traceExporter: new OTLPTraceExporter({
    // jaeger:4318 is the OTLP/HTTP receiver added in Area E step 1 (docker-compose.yml).
    url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || "http://jaeger:4318/v1/traces",
  }),
  instrumentations: [
    new HttpInstrumentation({
      // Docker's healthcheck hits /ready every 10s; skip it so Jaeger isn't flooded with
      // near-identical single-span traces (same choice, and same verified result - no orphan
      // child spans left behind - as Pricing's telemetry.js).
      ignoreIncomingRequestHook: (request) => request.url === "/ready",
    }),
    new ExpressInstrumentation(),
    new PgInstrumentation(),
    new UndiciInstrumentation(),
  ],
});

sdk.start();

// Flush any span still buffered in memory before the process exits, so the last request before
// a SIGTERM (e.g. `docker compose down`) isn't silently dropped.
process.on("SIGTERM", () => {
  sdk.shutdown().catch(() => {});
});
