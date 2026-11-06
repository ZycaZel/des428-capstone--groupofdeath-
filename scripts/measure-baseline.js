#!/usr/bin/env node
// =============================================================================
// Baseline measurement (Area A evidence).
//
// Runs N complete trips through the gateway, one after another:
//   create trip (rider) -> accept (driver) -> start (driver) -> complete (driver)
// and records how long each HTTP call takes. Saves the raw timings (JSON) and a
// summary table (Markdown) to docs/evidence/, stamped with date and git commit.
//
// Run it on the UNTOUCHED system first ("before"), then again after each
// extraction ("after"), and compare the two summaries in the dossier.
//
// Usage (from the repo root, with `docker compose up` running):
//   node scripts/measure-baseline.js                 # 50 trips, label "baseline"
//   node scripts/measure-baseline.js 50 after-trips  # 50 trips, label "after-trips"
//
// Environment (optional):
//   BASE_URL   default http://localhost:8080   (the gateway)
//
// Why 50 trips: the monolith rate-limits each client IP to 300 requests per minute.
// 50 trips x 4 calls + 2 logins = 202 requests, safely under that.
// =============================================================================
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");

const BASE = process.env.BASE_URL || "http://localhost:8080";
const TRIPS = parseInt(process.argv[2], 10) || 50;
const LABEL = process.argv[3] || "baseline";

// Seeded accounts from the bangkok-ride README (same password for all).
const RIDER = { email: "nong@example.com", password: "RideHail-2026!" };
const DRIVER = { email: "kiat@example.com", password: "RideHail-2026!" };

const TRIP_BODY = {
  pickup_addr: "Terminal 21, Sukhumvit",
  pickup_lat: 13.7367,
  pickup_lng: 100.5626,
  dropoff_addr: "Silom Complex",
  dropoff_lat: 13.7278,
  dropoff_lng: 100.5341,
};

// One timed HTTP call. Returns { status, body, ms }.
async function call(method, urlPath, { token, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const t0 = performance.now();
  const res = await fetch(BASE + urlPath, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const ms = performance.now() - t0;
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json, ms };
}

function expect(step, res, wanted) {
  if (res.status !== wanted) {
    const hint = res.status === 429
      ? " (rate limited: wait a minute, or run fewer trips)"
      : "";
    throw new Error(`${step}: expected ${wanted}, got ${res.status}${hint} ${JSON.stringify(res.body)}`);
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function summarize(values) {
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / (s.length || 1);
  return {
    n: s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    max: s[s.length - 1] || 0,
    mean,
  };
}

function gitCommit() {
  try { return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); }
  catch { return "unknown"; }
}

async function main() {
  console.log(`Measuring ${TRIPS} trips against ${BASE} (label: ${LABEL})`);

  const riderLogin = await call("POST", "/riders/login", { body: RIDER });
  expect("rider login", riderLogin, 200);
  const driverLogin = await call("POST", "/drivers/login", { body: DRIVER });
  expect("driver login", driverLogin, 200);
  const riderToken = riderLogin.body.token;
  const driverToken = driverLogin.body.token;

  const timings = { create: [], accept: [], start: [], complete: [], total: [] };

  for (let i = 1; i <= TRIPS; i++) {
    const created = await call("POST", "/trips", { token: riderToken, body: TRIP_BODY });
    expect(`trip ${i} create`, created, 201);
    const id = created.body.id;

    const accepted = await call("POST", `/trips/${id}/accept`, { token: driverToken });
    expect(`trip ${i} accept`, accepted, 200);
    const started = await call("POST", `/trips/${id}/start`, { token: driverToken });
    expect(`trip ${i} start`, started, 200);
    const completed = await call("POST", `/trips/${id}/complete`, { token: driverToken });
    expect(`trip ${i} complete`, completed, 200);

    timings.create.push(created.ms);
    timings.accept.push(accepted.ms);
    timings.start.push(started.ms);
    timings.complete.push(completed.ms);
    timings.total.push(created.ms + accepted.ms + started.ms + completed.ms);

    if (i % 10 === 0) console.log(`  ${i}/${TRIPS} trips done`);
  }

  const summary = Object.fromEntries(
    Object.entries(timings).map(([step, values]) => [step, summarize(values)])
  );

  // Save evidence files.
  const now = new Date();
  const stamp = now.toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const commit = gitCommit();
  const outDir = path.join(__dirname, "..", "docs", "evidence");
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `${LABEL}-${stamp}`);

  fs.writeFileSync(`${base}.json`, JSON.stringify({
    label: LABEL, base_url: BASE, trips: TRIPS, commit, measured_at: now.toISOString(),
    summary_ms: summary, raw_ms: timings,
  }, null, 2));

  const f = (x) => x.toFixed(1);
  const rows = Object.entries(summary)
    .map(([step, s]) => `| ${step} | ${s.n} | ${f(s.p50)} | ${f(s.p95)} | ${f(s.max)} | ${f(s.mean)} |`)
    .join("\n");
  const md = [
    `# ${LABEL} - response times`,
    "",
    `- Measured: ${now.toISOString()}`,
    `- Git commit: ${commit}`,
    `- Target: ${BASE}`,
    `- Trips: ${TRIPS}, run one after another (one client)`,
    "",
    "| Step | Calls | p50 (ms) | p95 (ms) | max (ms) | mean (ms) |",
    "| --- | --- | --- | --- | --- | --- |",
    rows,
    "",
  ].join("\n");
  fs.writeFileSync(`${base}.md`, md);

  console.log("\n" + md);
  console.log(`Saved: ${base}.json and ${base}.md`);
}

main().catch((err) => {
  console.error("Measurement failed:", err.message);
  process.exit(1);
});
