// Area E: OpenTelemetry tracing bootstrap for the Pricing service.
//
// Loaded with `node --require ./src/telemetry.js src/server.js` (see Dockerfile) so this file
// runs and registers instrumentation BEFORE server.js requires express/pg. Auto-instrumentation
// works by patching a module's exports the first time it is require()'d (e.g. wrapping
// pg.Client.prototype.query to start a span around it); if the real app required that module
// first, the un-wrapped functions would already be cached and there would be nothing left to
// patch. --require makes this file win that race, for every module required anywhere later.
//
// What each instrumentation below watches:
//   http    - every incoming HTTP request becomes a span (this is the root span of each trace,
//             unless the request arrived with a W3C "traceparent" header from a caller that is
//             already inside a trace - Pricing makes no outbound calls yet, so nobody sends us
//             one today; every request here starts a fresh trace until a later Area E step adds
//             the same instrumentation to the services that call us).
//   express - adds the matched route ("/pricing/quote") onto that span, instead of just the path.
//   pg      - every Postgres query becomes a child span under the request span.
//
// NOT loaded by the test image (services/pricing/Dockerfile's test stage runs plain "npm test"),
// so the pricing-test suite is unaffected by any of this.
"use strict";

const { NodeSDK } = require("@opentelemetry/sdk-node");
const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
const { ExpressInstrumentation } = require("@opentelemetry/instrumentation-express");
const { PgInstrumentation } = require("@opentelemetry/instrumentation-pg");
const { Resource } = require("@opentelemetry/resources");

// "service.name" is the one attribute every span carries that says which process made it -
// it's what separates "pricing" from "trips" from "monolith" in the Jaeger UI's service list.
const resource = new Resource({ "service.name": "pricing" });

const sdk = new NodeSDK({
  resource,
  traceExporter: new OTLPTraceExporter({
    // jaeger:4318 is the OTLP/HTTP receiver added in Area E step 1 (docker-compose.yml).
    url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || "http://jaeger:4318/v1/traces",
  }),
  instrumentations: [
    new HttpInstrumentation({
      // Docker's healthcheck hits /ready every 10s; without this, Jaeger fills up with
      // near-identical single-span traces that are never worth looking at during the demo.
      ignoreIncomingRequestHook: (request) => request.url === "/ready",
    }),
    new ExpressInstrumentation(),
    new PgInstrumentation(),
  ],
});

sdk.start();

// Flush any span still buffered in memory before the process exits, so the last request before
// a SIGTERM (e.g. `docker compose down`) isn't silently dropped.
process.on("SIGTERM", () => {
  sdk.shutdown().catch(() => {});
});
