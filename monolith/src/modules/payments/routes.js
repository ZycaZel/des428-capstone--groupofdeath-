"use strict";

const express = require("express");
const { authenticate } = require("../../middleware/auth");
const { parseId } = require("../../util/parseId");
const tripsRepository = require("../trips/repository");
const service = require("./service");

const router = express.Router();

router.get("/payments/:id", authenticate, (req, res) => {
  const payment = service.getPayment(parseId(req.params.id, "payment id"), req.auth, tripsRepository);
  res.status(200).json(payment);
});

module.exports = router;
