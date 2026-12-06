// Release plan S1.4 (2026-12-06): behind Cloudflare the limits and logs must see the visitor, not
// Cloudflare's edge; a visitor who reaches the app directly must not be able to choose an address.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const { useClientAddress, isCloudflare } = require("../middleware/clientAddress");
const { ipKey } = require("../middleware/security");

// Like app.js: one trusted proxy hop (Railway's), then this middleware.
function echoApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(useClientAddress);
  app.get("/", (req, res) => res.json({ ip: req.ip, key: ipKey(req) }));
  return app;
}

test("Cloudflare's published ranges are recognised, in IPv4, IPv6 and mapped form", () => {
  assert.equal(isCloudflare("162.158.10.20"), true);
  assert.equal(isCloudflare("::ffff:104.16.1.1"), true);
  assert.equal(isCloudflare("2606:4700:10::ac43:1"), true);
  assert.equal(isCloudflare("49.36.120.5"), false);
  assert.equal(isCloudflare("not an address"), false);
  assert.equal(isCloudflare(undefined), false);
});

test("a request forwarded by Cloudflare is counted by the visitor's own address", async () => {
  const res = await request(echoApp())
    .get("/")
    .set("X-Forwarded-For", "49.36.120.5, 162.158.10.20")
    .set("CF-Connecting-IP", "49.36.120.5");
  assert.equal(res.body.ip, "49.36.120.5");
  assert.equal(res.body.key, "49.36.120.5", "the rate limits key on the visitor");
});

test("two visitors behind the same Cloudflare edge get separate limits", async () => {
  const app = echoApp();
  const a = await request(app).get("/").set("X-Forwarded-For", "162.158.10.20").set("CF-Connecting-IP", "49.36.120.5");
  const b = await request(app).get("/").set("X-Forwarded-For", "162.158.10.20").set("CF-Connecting-IP", "117.99.4.8");
  assert.notEqual(a.body.key, b.body.key);
});

test("an IPv6 visitor behind Cloudflare is keyed by their /64", async () => {
  const res = await request(echoApp())
    .get("/")
    .set("X-Forwarded-For", "2405:8100:8000::1")
    .set("CF-Connecting-IP", "2401:4900:1c2a:5b6c:1:2:3:4");
  assert.equal(res.body.key, "2401:4900:1c2a:5b6c::/64");
});

test("a visitor calling the app directly cannot choose an address with the header", async () => {
  const res = await request(echoApp())
    .get("/")
    .set("X-Forwarded-For", "49.36.120.5")
    .set("CF-Connecting-IP", "10.0.0.1");
  assert.equal(res.body.ip, "49.36.120.5", "the header is ignored when Cloudflare did not forward the request");
});

test("a Cloudflare request without a usable header keeps Cloudflare's address", async () => {
  const res = await request(echoApp())
    .get("/")
    .set("X-Forwarded-For", "162.158.10.20")
    .set("CF-Connecting-IP", "garbage");
  assert.equal(res.body.ip, "162.158.10.20");
});

test("app.js reads the visitor's address before any limit, log or route", () => {
  const fs = require("fs");
  const path = require("path");
  const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const mounted = source.indexOf("middleware/clientAddress\").useClientAddress");
  assert.ok(mounted > 0, "the middleware is mounted");
  for (const later of ["activityTracker", "apiLimiter", "app.use(\"/api", "require(\"./routes/"]) {
    const at = source.indexOf(later);
    if (at >= 0) assert.ok(at > mounted, `${later} comes after the client address`);
  }
});
