# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------------------------
# deps: full dependency set (incl. devDependencies), with a compile toolchain available in case
# better-sqlite3's prebuilt binary doesn't match this platform and it has to build from source.
# ---------------------------------------------------------------------------------------------
FROM node:20-slim AS deps
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install

# ---------------------------------------------------------------------------------------------
# prod-deps: production-only dependency set for the runtime image (no supertest, no dev tooling).
# ---------------------------------------------------------------------------------------------
FROM node:20-slim AS prod-deps
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# ---------------------------------------------------------------------------------------------
# test: deps + source. Target used by the `test` compose service (docker compose run --rm test).
# ---------------------------------------------------------------------------------------------
FROM deps AS test
WORKDIR /app
COPY . .
CMD ["npm", "test"]

# ---------------------------------------------------------------------------------------------
# runtime: slim final image, non-root, production deps only.
# ---------------------------------------------------------------------------------------------
FROM node:20-slim AS runtime
ENV NODE_ENV=production
RUN groupadd --system --gid 1001 bangkokride \
  && useradd --system --uid 1001 --gid bangkokride bangkokride
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY views ./views
COPY public ./public
RUN mkdir -p /app/data && chown -R bangkokride:bangkokride /app
USER bangkokride
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:8080/health', r => process.exit(r.statusCode===200?0:1)).on('error', () => process.exit(1))"
# Area E: --require loads and runs telemetry.js BEFORE server.js, so OpenTelemetry's
# instrumentation patches http/express/undici before server.js ever requires them (same reason
# as services/pricing and services/trips). Only this runtime stage loads it - the test stage
# above still runs plain "npm test", so monolith-test is untouched by any of this.
CMD ["node", "--require", "./src/telemetry.js", "src/server.js"]
