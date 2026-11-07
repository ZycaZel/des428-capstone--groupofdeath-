# Area B - latency before vs after (same machine, same method)

- Measured: 2026-11-07, one Mac, Docker Desktop
- Tool: `scripts/measure-baseline.js 50 <label>` run in a `node:20-slim` container on the compose
  network, `BASE_URL=http://gateway:80`; 5-trip warm-up first (not kept); 3 runs per version
- before = commit 7965d97 (Area C merged, no Area B code: monolith-signed HS256, no service tokens)
- after  = commit 68adacd (Keycloak RS256 + JWKS everywhere, service tokens on every internal call)
- The script names files by the minute, so only the last run of each is kept as .md/.json next to
  this file (before-auth-2026-11-07-15-18, after-auth-2026-11-07-15-17); all six runs are below,
  copied from the terminal.

Whole trip (create + accept + start + complete), 50 trips, one client, ms:

| Version | Run | p50 | p95 | max | mean |
| --- | --- | --- | --- | --- | --- |
| before | 1 | 14.4 | 18.1 | 20.3 | 14.8 |
| before | 2 | 13.9 | 17.6 | 19.4 | 14.3 |
| before | 3 | 13.6 | 15.4 | 19.2 | 13.8 |
| after  | 1 | 14.3 | 18.9 | 21.9 | 14.7 |
| after  | 2 | 13.5 | 17.7 | 31.4 | 14.3 |
| after  | 3 | 13.2 | 15.4 | 17.8 | 13.2 |
