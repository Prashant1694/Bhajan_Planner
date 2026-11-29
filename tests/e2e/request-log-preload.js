// Smoke-test server only (loaded with NODE_OPTIONS=--require, see env.js): appends every request the
// app receives to <E2E_RUN>/requests.log, so the smoke test can count what really reaches the server
// (requests made by the service worker included).
const http = require("http");
const fs = require("fs");
const path = require("path");

const LOG = path.join(process.env.E2E_FAKE_R2_LOG_DIR || process.cwd(), "requests.log");
const originalEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req) {
  if (event === "request" && req && req.url && req.headers && /^localhost:|^127\.0\.0\.1:/.test(String(req.headers.host || ""))) {
    try {
      fs.appendFileSync(LOG, `${Date.now()} ${req.method} ${req.url}\n`);
    } catch (_) {}
  }
  return originalEmit.apply(this, arguments);
};
