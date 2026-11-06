// Boot: create + seed our own Postgres tables, then listen.
// Retries the database for up to ~30 s, because Postgres may still be starting.
"use strict";

const db = require("./db");
const { buildApp } = require("./app");

const PORT = Number(process.env.PORT || 3003);

async function waitForDb(attempts = 30) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await db.ping();
      return;
    } catch (err) {
      // Log WHY (wrong password, wrong host, not started yet...), not just that it failed.
      console.log(JSON.stringify({ level: "warn", service: "pricing", msg: "database not ready", attempt: i, err: err.message }));
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error("database never became ready");
}

async function main() {
  await waitForDb();
  await db.migrateAndSeed();
  const server = buildApp().listen(PORT, () => {
    console.log(JSON.stringify({ level: "info", service: "pricing", msg: "listening", port: PORT }));
  });

  const shutdown = () => {
    server.close(() => db.pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(JSON.stringify({ level: "error", service: "pricing", msg: "failed to start", err: err.message }));
  process.exit(1);
});
