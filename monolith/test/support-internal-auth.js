// Area B test helper: the monolith's /internal API now needs a trips-service token, exactly like the
// real Trips service sends. Fetched once from Keycloak (synchronously, so any test can use it).
"use strict";

const { execFileSync } = require("node:child_process");

const FETCH =
  'const b=new URLSearchParams({grant_type:"client_credentials",client_id:"trips-service",client_secret:process.env.TRIPS_CLIENT_SECRET||""});' +
  'fetch(process.env.KEYCLOAK_TOKEN_URL,{method:"POST",body:b}).then(r=>r.json()).then(j=>process.stdout.write(j.access_token||""))';

let cached;
function internalAuthHeader() {
  if (cached === undefined) {
    cached = execFileSync(process.execPath, ["-e", FETCH]).toString().trim();
    if (cached.length === 0) throw new Error("could not get a trips-service token (KEYCLOAK_TOKEN_URL / TRIPS_CLIENT_SECRET)");
  }
  return { Authorization: `Bearer ${cached}` };
}

module.exports = { internalAuthHeader };
