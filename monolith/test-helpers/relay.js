// Test helper: drive the outbox relay to quiescence. The relay is never auto-started in tests
// (config.relayAutostart is false when NODE_ENV=test), so tests that assert on relay side effects
// (review aggregates, notifications) call drainRelay() explicitly to make the async concern happen
// deterministically.
"use strict";

const { runRelayOnce } = require("../src/relay");

// Process events until a tick claims nothing new. Returns the total number processed.
function drainRelay() {
  let total = 0;
  let processed;
  do {
    processed = runRelayOnce();
    total += processed;
  } while (processed > 0);
  return total;
}

module.exports = { drainRelay };
