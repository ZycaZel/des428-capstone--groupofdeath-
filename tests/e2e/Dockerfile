# Runs the whole-system tests against the gateway: docker compose run --rm e2e-test
FROM node:20-slim
WORKDIR /app
COPY package.json ./
RUN npm install
COPY test ./test
CMD ["npm", "test"]
