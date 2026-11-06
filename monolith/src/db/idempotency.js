// Generic Idempotency-Key support, used by POST /trips, POST /trips/:id/accept and wallet top-up.
// A repeated key on the same endpoint replays the stored {statusCode, body} instead of repeating
// the write.
//
// Keys are SCOPED TO THE ACTOR: the stored key is `${actor}:${key}`, where the caller passes a
// ROLE-QUALIFIED actor (e.g. "rider:5", "driver:5") — riders and drivers are separate id spaces,
// so the role prefix keeps rider 5 and driver 5 from colliding. One principal's client-generated
// Idempotency-Key can never replay another's response; reusing a key you observed just creates
// your own record. This is how real APIs (e.g. Stripe) scope idempotency to the calling principal.
"use strict";

const { getDb } = require("./index");
const { ConflictError } = require("../middleware/error");

function find(key) {
  return getDb().prepare("SELECT * FROM idempotency_keys WHERE key = ?").get(key);
}

function save(key, endpoint, statusCode, body) {
  getDb()
    .prepare(
      `INSERT INTO idempotency_keys (key, endpoint, response_json, status_code)
       VALUES (?, ?, ?, ?)`
    )
    .run(key, endpoint, JSON.stringify(body), statusCode);
}

// Runs `performWrite` (a synchronous function returning {statusCode, body}) under the given
// idempotency key + endpoint, atomically: lookup, write, and key-save all happen inside one
// db.transaction, so a crash between "wrote the trip" and "recorded the key" cannot happen, and
// two requests racing on the same key cannot both perform the write (the second one to reach the
// INSERT on idempotency_keys.key, a PRIMARY KEY, fails with a constraint error inside the
// transaction, which the caller sees as a thrown error rather than a silent double-write).
//
// If `key` is falsy, idempotency is skipped entirely and `performWrite` still runs inside its own
// transaction for consistency of caller code.
function withIdempotency(key, endpoint, performWrite, actor = null) {
  const scoped = key ? `${actor}:${key}` : null;
  const run = getDb().transaction(() => {
    if (scoped) {
      const existing = find(scoped);
      if (existing) {
        if (existing.endpoint !== endpoint) {
          throw new ConflictError(
            "Idempotency-Key has already been used for a different request"
          );
        }
        return {
          statusCode: existing.status_code,
          body: JSON.parse(existing.response_json),
          replayed: true,
        };
      }
    }

    const result = performWrite();
    if (scoped) {
      save(scoped, endpoint, result.statusCode, result.body);
    }
    return { ...result, replayed: false };
  });

  return run();
}

module.exports = { find, save, withIdempotency };
