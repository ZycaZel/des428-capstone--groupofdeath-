// Payments + Wallet service - step 0 stub.
// Only answers /health so docker compose can boot and check it.
// The real payment, wallet and withdrawal routes are copied in from the monolith later.
"use strict";

const express = require("express");

const app = express();
const port = Number(process.env.PORT || 3002);

// Liveness: the process is up. Never touches the database.
app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "payments" });
});

app.listen(port, () => {
  console.log(JSON.stringify({ level: "info", msg: "payments service listening", port }));
});
