// Trips service - step 0 stub.
// Only answers /health so docker compose can boot and check it.
// The real trip routes are copied in from the monolith's trips module later.
"use strict";

const express = require("express");

const app = express();
const port = Number(process.env.PORT || 3001);

// Liveness: the process is up. Never touches the database.
app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "trips" });
});

app.listen(port, () => {
  console.log(JSON.stringify({ level: "info", msg: "trips service listening", port }));
});
