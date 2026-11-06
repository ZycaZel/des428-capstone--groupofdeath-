// A tiny stand-in for the Trips service, for the monolith's OWN in-process tests.
// The real Trips service is tested end to end (services/trips/test); here we only need the few
// answers the monolith asks Trips for: "who is on trip N, and is it completed?", a trip list,
// cancellation reasons. Tests put the trips they need into it with fakeTrips.put({...}).
"use strict";

const http = require("node:http");

const trips = new Map();

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://fake");
  const m = url.pathname.match(/^\/internal\/trips\/(\d+)$/);
  if (req.method === "GET" && m) {
    const trip = trips.get(Number(m[1]));
    return trip ? send(res, 200, trip) : send(res, 404, { error: "trip not found" });
  }
  if (req.method === "GET" && (url.pathname === "/internal/trips" || url.pathname === "/trips")) {
    const all = [...trips.values()];
    return send(res, 200, all, { "X-Total-Count": String(all.length), "X-Page": "1" });
  }
  if (req.method === "GET" && url.pathname === "/internal/cancellation-reasons") return send(res, 200, []);
  return send(res, 404, { error: `fake trips: no route ${req.method} ${url.pathname}` });
});

// A port that is stable for this test process, so config.tripsUrl can be set before it is read.
const port = 40000 + (process.pid % 20000);
server.listen(port, "127.0.0.1");
server.unref(); // never keep the test process alive

let nextId = 9001;
module.exports = {
  url: `http://127.0.0.1:${port}`,
  // put({ rider_id, driver_id, status }) -> the stored trip (gets an id if none given)
  put(trip) {
    const t = { id: trip.id || nextId++, status: "completed", ride_type: "instant", ...trip };
    trips.set(t.id, t);
    return t;
  },
  clear: () => trips.clear(),
};
