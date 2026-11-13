// Area B: tokens for service-to-service calls (OAuth2 client credentials against Keycloak).
// This service signs in AS ITSELF (its own Keycloak client + secret), never as a user.
// The token is cached and renewed 30 s before it expires, and concurrent callers share one request,
// so a busy service asks Keycloak about once per token lifetime, not once per call.
"use strict";

function createServiceTokenSource({ tokenUrl, clientId, clientSecret, timeoutMs = 2000 }) {
  let token = null;
  let refreshAt = 0;
  let inflight = null;

  async function fetchToken() {
    if (!clientSecret) throw new Error(`no client secret configured for ${clientId}`);
    const res = await fetch(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) throw new Error(`token endpoint answered ${res.status} ${json.error || ""}`.trim());
    token = json.access_token;
    refreshAt = Date.now() + Math.max(5, (json.expires_in || 60) - 30) * 1000;
    return token;
  }

  function getToken() {
    if (token && Date.now() < refreshAt) return Promise.resolve(token);
    if (inflight === null) inflight = fetchToken().finally(() => { inflight = null; });
    return inflight;
  }
  // Forget the cached token. Called when the other service answers 401: Keycloak restarted with new
  // signing keys (they are not committed, so every fresh boot makes new ones) or the token was revoked.
  getToken.invalidate = () => { token = null; refreshAt = 0; };
  return getToken;
}

module.exports = { createServiceTokenSource };
