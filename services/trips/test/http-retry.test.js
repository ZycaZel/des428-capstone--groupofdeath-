// Area D: unit tests for the retry rules in src/clients/http.js, against a tiny fake server.
"use strict";

process.env.HTTP_RETRY_BASE_MS = "5";
process.env.HTTP_TIMEOUT_MS = "300";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { callJson } = require("../src/clients/http");

function fake(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
const stop = (s) => { s.closeAllConnections(); s.close(); };
const reply = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

test("Area D: a GET that gets 503 is retried and succeeds on the next attempt", async () => {
  let calls = 0;
  const s = await fake((req, res) => { calls += 1; return calls === 1 ? reply(res, 503, {}) : reply(res, 200, { ok: true }); });
  try {
    assert.deepEqual(await callJson("fake", urlOf(s), "GET", "/x"), { ok: true });
    assert.equal(calls, 2);
  } finally { stop(s); }
});

test("Area D: a POST without an Idempotency-Key is never retried", async () => {
  let calls = 0;
  const s = await fake((req, res) => { calls += 1; reply(res, 503, {}); });
  try {
    await assert.rejects(callJson("fake", urlOf(s), "POST", "/x", { a: 1 }), /unavailable/);
    assert.equal(calls, 1);
  } finally { stop(s); }
});

test("Area D: a POST with an Idempotency-Key is retried and sends the SAME key each time", async () => {
  const keys = [];
  const s = await fake((req, res) => { keys.push(req.headers["idempotency-key"]); return keys.length === 1 ? reply(res, 503, {}) : reply(res, 201, { saved: true }); });
  try {
    assert.deepEqual(await callJson("fake", urlOf(s), "POST", "/x", { a: 1 }, "rid", undefined, { idempotencyKey: "settlement:42" }), { saved: true });
    assert.deepEqual(keys, ["settlement:42", "settlement:42"]);
  } finally { stop(s); }
});

test("Area D: 400 and 401 are not retried", async () => {
  let calls = 0;
  const s = await fake((req, res) => { calls += 1; return req.url === "/bad" ? reply(res, 400, { error: "bad" }) : reply(res, 401, { error: "no" }); });
  try {
    await assert.rejects(callJson("fake", urlOf(s), "GET", "/bad"), /bad/);
    assert.equal(calls, 1);
    await assert.rejects(callJson("fake", urlOf(s), "GET", "/auth"), (err) => err.tokenRejected === true);
    assert.equal(calls, 2);
  } finally { stop(s); }
});

test("Area D: a reply slower than the timeout is retried, then we give up after 3 attempts", async () => {
  let calls = 0;
  const s = await fake((req, res) => { calls += 1; setTimeout(() => reply(res, 200, {}), 1000); });
  try {
    await assert.rejects(callJson("fake", urlOf(s), "GET", "/slow"), /unavailable/);
    assert.equal(calls, 3);
  } finally { stop(s); }
});
