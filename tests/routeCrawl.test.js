// Audit P8.1: every GET route the app has is requested, as a visitor and as a super admin, and none may answer
// with a server error (about half of them were never requested by any test). Route parameters get a sample
// value: a missing record is a 404, which is fine; a crash is not. Routes that would end the test's sign-in or
// never finish (an event stream) are left out and named below.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function extractCsrf(html) {
  const meta = String(html).match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = String(html).match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

// Every GET path of the app's router, nested routers included.
function getPaths(router, prefix = "") {
  const out = [];
  for (const layer of (router && router.stack) || []) {
    if (layer.route && layer.route.methods && layer.route.methods.get) {
      const p = layer.route.path;
      (Array.isArray(p) ? p : [p]).forEach((one) => {
        if (typeof one === "string") out.push(prefix + one);
      });
    } else if (layer.handle && layer.handle.stack) {
      out.push(...getPaths(layer.handle, prefix));
    }
  }
  return out;
}

const SKIP = [
  /logout|sign-?out/i, // would end the session the next requests use
  /\/events$/, // an event stream never finishes
  /\/ws\//, // WebSocket upgrades
  /^\*|\(\.\*\)|\{\*/ // catch-alls
];
const SAMPLE = { date: "2026-11-26", session_date: "2026-11-26", sessionDate: "2026-11-26", year: "2026", token: "x" };

function concrete(p) {
  return p.replace(/:([A-Za-z_]+)\??/g, (_m, name) => encodeURIComponent(SAMPLE[name] || "1"));
}

test("P8.1: no GET route answers with a server error, for a visitor or a super admin", { timeout: 240000 }, async () => {
  const router = app.router || app._router;
  const paths = Array.from(new Set(getPaths(router))).filter((p) => !SKIP.some((re) => re.test(p))).sort();
  assert.ok(paths.length >= 80, `${paths.length} GET routes found`);

  const failures = [];
  const visitor = request.agent(app).set("X-Forwarded-For", "10.80.1.1");
  for (const p of paths) {
    const res = await visitor.get(concrete(p)).redirects(0);
    if (res.status >= 500) failures.push(`visitor ${p}: ${res.status}`);
  }

  const admin = request.agent(app).set("X-Forwarded-For", "10.80.1.2");
  const login = await admin.get("/admin-login");
  const signedIn = await admin.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(login.text)
  });
  assert.equal(signedIn.status, 200, "the super admin signs in");
  for (const p of paths) {
    const res = await admin.get(concrete(p)).redirects(0);
    if (res.status >= 500) failures.push(`admin ${p}: ${res.status} ${String(res.text || "").slice(0, 120)}`);
  }
  assert.deepEqual(failures, [], `${failures.length} routes failed`);
});
