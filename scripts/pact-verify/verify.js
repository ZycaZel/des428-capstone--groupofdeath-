// Area E, Stage B: Pact PROVIDER verification. Replays a contract file against a REAL, running
// service - not a mock. Invoked by ../pact-verify.sh, which brings the right containers up,
// mints the real token, and passes it in via PACT_SERVICE_TOKEN (never written to a file, never
// logged - not by that script, and not by this one either: see logLevel below).
//
// Verifying the "trips" boundary creates ONE REAL trip every run (see createRequestedTrip() and
// the "a trip in status requested exists" state handler below) - a real row in trips-db, through
// Trips' own public API, not a DB write.
"use strict";

const { Verifier } = require("@pact-foundation/pact");

const PROVIDER_BASE_URL = {
  trips: "http://trips:3001",
  pricing: "http://pricing:3003",
};

const [, , providerName, pactFile] = process.argv;
const baseUrl = PROVIDER_BASE_URL[providerName];
if (!baseUrl || !pactFile) {
  console.error("usage: node verify.js <trips|pricing> <pact-file-path>");
  process.exit(2);
}

const token = process.env.PACT_SERVICE_TOKEN;
if (!token) {
  console.error("PACT_SERVICE_TOKEN is not set");
  process.exit(2);
}

// See the "a trip in status requested exists" state handler below for why this exists and what
// it does. Logs in as a seeded rider directly against Keycloak (grant_type=password,
// authenticated as the "monolith" client - the exact mechanism monolith/src/clients/keycloak.js's
// passwordGrant() uses, reproduced here without needing the monolith container itself), then
// calls Trips' real POST /trips with that rider token. Returns the new trip's id. Never logs the
// rider token or password - see pact-verify.sh for where PACT_RIDER_PASSWORD and
// PACT_MONOLITH_CLIENT_SECRET come from and how they're handled.
async function createRequestedTrip() {
  const monolithSecret = process.env.PACT_MONOLITH_CLIENT_SECRET;
  const riderEmail = process.env.PACT_RIDER_EMAIL;
  const riderPassword = process.env.PACT_RIDER_PASSWORD;
  if (!monolithSecret || !riderEmail || !riderPassword) {
    throw new Error("missing PACT_MONOLITH_CLIENT_SECRET / PACT_RIDER_EMAIL / PACT_RIDER_PASSWORD");
  }

  const tokenRes = await fetch("http://keycloak:8081/realms/bangkok-ride/protocol/openid-connect/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: "monolith",
      client_secret: monolithSecret,
      grant_type: "password",
      username: riderEmail,
      password: riderPassword,
    }),
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(`rider login failed: HTTP ${tokenRes.status}`);
  }

  const tripRes = await fetch("http://trips:3001/trips", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokenJson.access_token}`,
    },
    body: JSON.stringify({
      pickup_addr: "Sanam Luang",
      pickup_lat: 13.7563,
      pickup_lng: 100.5018,
      dropoff_addr: "Siam",
      dropoff_lat: 13.7466,
      dropoff_lng: 100.5393,
      vehicle_type: "economy",
    }),
  });
  const tripJson = await tripRes.json().catch(() => ({}));
  if (!tripRes.ok || !tripJson.id) {
    throw new Error(`trip creation failed: HTTP ${tripRes.status} ${JSON.stringify(tripJson)}`);
  }
  return tripJson.id;
}

const opts = {
  provider: providerName,
  providerBaseUrl: baseUrl,
  pactUrls: [pactFile],
  // Pact's own Rust core logs at INFO by default, and Stage A's consumer run showed it printing
  // the FULL matched Authorization header value in that log line (with the harmless fake test
  // token there - this is the first run with a REAL one). WARN keeps that line from appearing.
  // TO VERIFY ON FIRST RUN: check the real output for any sign of the token anyway, and lower
  // this further (or patch around it) immediately if so - don't assume this setting is sufficient
  // just because it's intended to be.
  logLevel: "warn",
  requestFilter: (req, _res, next) => {
    // lowercase key: Node normalizes incoming header names to lowercase, and the contract
    // recorded by Stage A already carries a lowercase "authorization" key (its example value,
    // "Bearer test-service-token", baked into the pact file). Setting "Authorization" (capital A)
    // here would add a SECOND, differently-cased key instead of overwriting that one - http-proxy
    // would then forward both, producing a malformed/duplicated header. This was the actual cause
    // of this run's two 401s, confirmed by reading proxy.js's http-proxy wiring, not guessed.
    req.headers.authorization = `Bearer ${token}`;
    next();
  },
  stateHandlers: {
    // Creates ONE REAL trip through Trips' own public API (POST /trips) every time this state
    // handler runs - not a DB write, not a mock. Trip ids are never reused (services/trips/src/
    // db.js's own comment on primeTripIds: "reusing an id would attach old money to a new trip"),
    // so a fresh trip is made each run rather than reusing one from a previous run.
    //
    // Needs a real RIDER token, which needs its own login step - and rider login
    // (monolith's /riders/login, or beat3's rider_login()) is a MONOLITH route, not available
    // here: this boundary deliberately brings up only trips, trips-db, pricing, pricing-db,
    // keycloak (no monolith - see pact-verify.sh). Instead this logs in directly against
    // Keycloak with the SAME mechanism the monolith's own /riders/login uses internally
    // (monolith/src/clients/keycloak.js: passwordGrant - grant_type=password, authenticated as
    // the "monolith" client) - reaching only Keycloak; the monolith's PROCESS is never involved,
    // only its CLIENT REGISTRATION already imported into the realm.
    "a trip in status requested exists": async () => {
      const id = await createRequestedTrip();
      // Stage A's contract uses "7001" only as a placeholder example (see that file's header
      // comment) for its path matcher (fromProviderState). This is what gets substituted in for
      // real, here, during verification.
      return { id: `/internal/trips/${id}` };
    },
    // Pricing's zones/vehicle_types are static reference seed data, written once at boot and
    // never mutated by any demo or test in this project - true after every boot, fresh or not.
    // No handler needed beyond acknowledging the state name.
    "zones and vehicle types are seeded": async () => {},
  },
};

new Verifier(opts)
  .verifyProvider()
  .then(() => {
    console.log(`Pact verification OK: ${providerName}`);
    process.exit(0);
  })
  .catch((err) => {
    console.error(`Pact verification FAILED: ${providerName}: ${err.message}`);
    process.exit(1);
  });
