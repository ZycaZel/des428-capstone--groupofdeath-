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
const { PrometheusExporter } = require("@opentelemetry/exporter-prometheus");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
const { ExpressInstrumentation } = require("@opentelemetry/instrumentation-express");
const { PgInstrumentation } = require("@opentelemetry/instrumentation-pg");
const { Resource } = require("@opentelemetry/resources");

// "service.name" is the one attribute every span carries that says which process made it -
// it's what separates "pricing" from "trips" from "monolith" in the Jaeger UI's service list.
const resource = new Resource({ "service.name": "pricing" });

// Area E step 5: Prometheus metrics. This starts its OWN tiny HTTP server (separate from the
// app's Express server) on :9464, serving Prometheus's pull-based text format at /metrics -
// Prometheus (docker-compose.yml's "pricing" scrape job, added in step 1) GETs it every 5s.
// The SAME instrumentations below already registered for tracing (http/express/pg) emit
// metrics too, automatically, once a metricReader exists - no new instrumentation needed, just
// this exporter and the `metricReader` line passed to NodeSDK further down.
//
// SECURITY NOTE (see ADR 006): @opentelemetry/exporter-prometheus carries a known advisory
// (GHSA-q7rr-3cgh-j5r3, high: a malformed HTTP request to its /metrics server can crash the
// process) for versions <0.217.0 - we are pinned at 0.57.1, inside that range, to stay
// consistent with the rest of this project's @opentelemetry/* family (bumping just this one
// package to the fixed 0.217.x line risks a peer-version mismatch against api/sdk-node/
// instrumentation-* already proven at 0.57.1/1.9.0 across three services). Accepted for this
// offline capstone demo: :9464 is only `expose`d to the Docker network (never in `ports:`,
// same policy as every other internal port here), and the only intended caller is Prometheus's
// own scraper.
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
