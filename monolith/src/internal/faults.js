// Area D: fault switches for the seam call Trips -> monolith POST /internal/settlements.
// Off unless ENABLE_FAULT_SWITCHES=true (docker-compose turns it on for the demo stack). Behind the
// same guards as every /internal route: nginx hides it (404) and it needs a trips-service token.
// The three switches the brief asks for:
//   lost-reply  the settlement is SAVED, then the connection is dropped without an answer
//   slow-reply  the settlement is SAVED, then the answer is held longer than Trips' timeout
//   down        for a time window every settlement gets 503 and nothing is saved
// lost-reply and slow-reply apply to the next `count` settlements; down applies for `seconds`.
// `writes` counts REAL (not replayed) settlement writes per trip, so a demo can prove "saved once".
"use strict";

const express = require("express");
const config = require("../config");

const MODES = ["lost-reply", "slow-reply", "down"];
const state = { mode: null, remaining: 0, delayMs: 3000, downUntil: 0, triggered: 0 };
const writes = new Map();

function snapshot() {
  return {
    enabled: config.enableFaultSwitches,
    mode: state.mode,
    remaining: state.remaining,
    delay_ms: state.delayMs,
    down_for_ms: Math.max(0, state.downUntil - Date.now()),
    triggered: state.triggered,
    writes: Object.fromEntries(writes),
  };
}

function onlyWhenEnabled(_req, res, next) {
  if (config.enableFaultSwitches) return next();
  res.status(404).json({ error: "not found" });
}

const router = express.Router();

router.get("/internal/faults", onlyWhenEnabled, (_req, res) => res.json(snapshot()));

router.post("/internal/faults", onlyWhenEnabled, (req, res) => {
  const { mode, count = 1, delay_ms: delayMs = 3000, seconds = 10 } = req.body || {};
  if (MODES.includes(mode) === false) {
    return res.status(400).json({ error: `mode must be one of ${MODES.join(", ")}` });
  }
  state.mode = mode;
  state.remaining = mode === "down" ? 0 : Number(count);
  state.delayMs = Number(delayMs);
  state.downUntil = mode === "down" ? Date.now() + Number(seconds) * 1000 : 0;
  state.triggered = 0;
  res.json(snapshot());
});

router.delete("/internal/faults", onlyWhenEnabled, (_req, res) => {
  Object.assign(state, { mode: null, remaining: 0, downUntil: 0, triggered: 0 });
  writes.clear();
  res.json(snapshot());
});

// Called first in the settlement route: in a "down" window, answer 503 and save nothing.
function settlementIsDown(res) {
  if (config.enableFaultSwitches && state.mode === "down" && Date.now() < state.downUntil) {
    state.triggered += 1;
    res.status(503).json({ error: "fault switch: settlements are down" });
    return true;
  }
  return false;
}

function recordWrite(tripId) {
  writes.set(String(tripId), (writes.get(String(tripId)) || 0) + 1);
}

// Called last, AFTER the settlement transaction committed: drop or delay the answer.
function reply(req, send) {
  if (config.enableFaultSwitches && state.remaining > 0) {
    state.remaining -= 1;
    state.triggered += 1;
    if (state.mode === "lost-reply") return req.socket.destroy();
    if (state.mode === "slow-reply") return setTimeout(send, state.delayMs);
  }
  send();
}

module.exports = { router, settlementIsDown, recordWrite, reply };
