#!/usr/bin/env node
// Baseline measurement (Area A evidence).
// Runs N complete trips through the gateway: create -> accept -> start -> complete,
// times each call, and saves JSON + Markdown to docs/evidence/.
// Usage: node scripts/measure-baseline.js [trips=50] [label=baseline]
// 50 trips x 4 calls + 2 logins = 202 requests, under the monolith's 300/min rate limit.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");

const BASE = process.env.BASE_URL || "http://localhost:8080";
const TRIPS = parseInt(process.argv[2], 10) || 50;
const LABEL = process.argv[3] || "baseline";

const RIDER = { email: "nong@example.com", password: "RideHail-2026!" };
const DRIVER = { email: "kiat@example.com", password: "RideHail-2026!" };
const TRIP_BODY = {
  pickup_addr: "Terminal 21, Sukhumvit", pickup_lat: 13.7367, pickup_lng: 100.5626,
  dropoff_addr: "Silom Complex", dropoff_lat: 13.7278, dropoff_lng: 100.5341,
};

async function call(method, urlPath, { token, body } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const t0 = performance.now();
  const res = await fetch(BASE + urlPath, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  const ms = performance.now() - t0;
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, ms };
}

function expect(step, res, wanted) {
  if (res.status !== wanted) {
    const hint = res.status === 429 ? " (rate limited: wait a minute, or run fewer trips)" : "";
    throw new Error(`${step}: expected ${wanted}, got ${res.status}${hint} ${JSON.stringify(res.body)}`);
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))];
}

function summarize(values) {
  const s = [...values].sort((a, b) => a - b);
  return {
    n: s.length, p50: percentile(s, 50), p95: percentile(s, 95),
    max: s[s.length - 1] || 0, mean: s.reduce((a, b) => a + b, 0) / (s.length || 1),
  };
}

function gitCommit() {
  try { return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); }
  catch { return "unknown"; }
}

async function main() {
  console.log(`Measuring ${TRIPS} trips against ${BASE} (label: ${LABEL})`);
  const r = await call("POST", "/riders/login", { body: RIDER }); expect("rider login", r, 200);
  const d = await call("POST", "/drivers/login", { body: DRIVER }); expect("driver login", d, 200);

  const timings = { create: [], accept: [], start: [], complete: [], total: [] };
  for (let i = 1; i <= TRIPS; i++) {
    const c = await call("POST", "/trips", { token: r.body.token, body: TRIP_BODY }); expect(`trip ${i} create`, c, 201);
    const id = c.body.id;
    const a = await call("POST", `/trips/${id}/accept`, { token: d.body.token }); expect(`trip ${i} accept`, a, 200);
    const s = await call("POST", `/trips/${id}/start`, { token: d.body.token }); expect(`trip ${i} start`, s, 200);
    const f = await call("POST", `/trips/${id}/complete`, { token: d.body.token }); expect(`trip ${i} complete`, f, 200);
    timings.create.push(c.ms); timings.accept.push(a.ms); timings.start.push(s.ms); timings.complete.push(f.ms);
    timings.total.push(c.ms + a.ms + s.ms + f.ms);
    if (i % 10 === 0) console.log(`  ${i}/${TRIPS} trips done`);
  }

  const summary = Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, summarize(v)]));
  const now = new Date();
  const stamp = now.toISOString().replace(/[:T]/g, "-").slice(0, 16);
  const commit = gitCommit();
  const outDir = path.join(__dirname, "..", "docs", "evidence");
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `${LABEL}-${stamp}`);

  fs.writeFileSync(`${base}.json`, JSON.stringify({ label: LABEL, base_url: BASE, trips: TRIPS, commit,
    measured_at: now.toISOString(), summary_ms: summary, raw_ms: timings }, null, 2));

  const f1 = (x) => x.toFixed(1);
  const md = [
    `# ${LABEL} - response times`, "",
    `- Measured: ${now.toISOString()}`, `- Git commit: ${commit}`, `- Target: ${BASE}`,
    `- Trips: ${TRIPS}, run one after another (one client)`, "",
    "| Step | Calls | p50 (ms) | p95 (ms) | max (ms) | mean (ms) |",
    "| --- | --- | --- | --- | --- | --- |",
    ...Object.entries(summary).map(([k, s]) => `| ${k} | ${s.n} | ${f1(s.p50)} | ${f1(s.p95)} | ${f1(s.max)} | ${f1(s.mean)} |`),
    "",
  ].join("\n");
  fs.writeFileSync(`${base}.md`, md);
  console.log("\n" + md);
  console.log(`Saved: ${base}.json and ${base}.md`);
}

main().catch((err) => { console.error("Measurement failed:", err.message); process.exit(1); });