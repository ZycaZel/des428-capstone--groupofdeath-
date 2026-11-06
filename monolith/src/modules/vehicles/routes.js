"use strict";

const express = require("express");
const service = require("./service");

const router = express.Router();

// Public: the vehicle-class picker the request-a-ride form and API clients read.
router.get("/vehicle-types", (_req, res) => {
  res.status(200).json(service.list());
});

module.exports = router;
