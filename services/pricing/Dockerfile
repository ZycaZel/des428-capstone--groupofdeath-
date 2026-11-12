# Pricing service image: Node 20, production deps only, non-root user.
FROM node:20-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
USER node
EXPOSE 3003
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "require('http').get('http://127.0.0.1:3003/ready', r => process.exit(r.statusCode===200?0:1)).on('error', () => process.exit(1))"
# Area E: --require loads and runs telemetry.js BEFORE server.js, so OpenTelemetry's
# instrumentation patches http/express/pg before server.js ever requires them (see telemetry.js
# for why the order matters). Only the runtime image loads it - the test stage below still runs
# plain "npm test", so the four test suites are untouched by tracing.
CMD ["node", "--require", "./src/telemetry.js", "src/server.js"]

# Test image: same source plus dev deps and the test folder (docker compose run --rm pricing-test).
FROM node:20-slim AS test
WORKDIR /app
COPY package.json ./
RUN npm install
COPY src ./src
COPY test ./test
CMD ["npm", "test"]
