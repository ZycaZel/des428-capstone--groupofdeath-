// Shared helpers for spinning up a throwaway rider/driver in a test's DB and getting a bearer
// token for them, so lifecycle tests aren't full of repeated register/login boilerplate.
//
// registerAndLoginDriver approves the driver by default (via the real driversService.approve), so
// every existing lifecycle test — which needs a driver that can accept — keeps working now that an
// approval gate exists. Gate tests opt out with { approved: false }.
"use strict";

const { randomUUID } = require("node:crypto");
const request = require("supertest");
const driversService = require("../src/modules/drivers/service");

async function registerAndLoginRider(app, overrides = {}) {
  const email = overrides.email || `rider-${randomUUID()}@example.com`;
  const password = overrides.password || "TestPass123!";

  const registerRes = await request(app)
    .post("/riders")
    .send({ email, password, name: overrides.name || "Test Rider", phone: overrides.phone });

  const loginRes = await request(app).post("/riders/login").send({ email, password });

  return { id: registerRes.body.id, email, password, token: loginRes.body.token };
}

async function registerAndLoginDriver(app, overrides = {}) {
  const email = overrides.email || `driver-${randomUUID()}@example.com`;
  const password = overrides.password || "TestPass123!";
  const approved = overrides.approved !== false; // default: approved

  const registerRes = await request(app)
    .post("/drivers")
    .send({
      email,
      password,
      name: overrides.name || "Test Driver",
      vehicle_plate: overrides.vehicle_plate || "1AB-1234",
      vehicle_model: overrides.vehicle_model || "Toyota Vios",
      vehicle_type: overrides.vehicle_type,
    });

  if (approved) {
    driversService.approve(registerRes.body.id, null);
  }

  const loginRes = await request(app).post("/drivers/login").send({ email, password });

  return {
    id: registerRes.body.id,
    email,
    password,
    token: loginRes.body.token,
    approval_status: approved ? "approved" : registerRes.body.approval_status,
  };
}

module.exports = { registerAndLoginRider, registerAndLoginDriver };
