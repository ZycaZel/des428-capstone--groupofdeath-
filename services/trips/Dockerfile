# Trips service image: Node 20, production deps only, non-root user.
FROM node:20-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
USER node
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "require('http').get('http://127.0.0.1:3001/ready', r => process.exit(r.statusCode===200?0:1)).on('error', () => process.exit(1))"
# Area E: --require loads and runs telemetry.js BEFORE server.js, so OpenTelemetry's
# instrumentation patches http/express/pg/undici before server.js ever requires them (same
# reason as services/pricing/Dockerfile). Only the runtime image loads it - the test stage below
# still runs plain "npm test", so trips-test is untouched by any of this.
CMD ["node", "--require", "./src/telemetry.js", "src/server.js"]

# Test image: black-box tests against the running stack (docker compose run --rm trips-test).
FROM node:20-slim AS test
WORKDIR /app
COPY package.json ./
RUN npm install
COPY src ./src
COPY test ./test
COPY pact ./pact
CMD ["npm", "test"]
