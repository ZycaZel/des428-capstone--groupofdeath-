// Express 4 does not catch errors thrown inside async route handlers; this forwards them to the
// error handler. Needed now that requesting and completing a trip wait on the Pricing service.
"use strict";

module.exports = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
