// Redesign R0.8: a signed-in singer's or an admin's page is marked personal by the server (X-BP-Personal: 1).
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

test("R0.8: pages are marked personal for a signed-in singer or admin, never for a visitor", async () => {
  for (const page of ["/plan-view", "/master-bank", "/"]) {
    const res = await request(app).get(page);
    assert.equal(res.status, 200, page);
    assert.equal(res.headers["x-bp-personal"], undefined, `${page} is not personal for a visitor`);
  }

  const singer = request.agent(app);
  const login = await singer.get("/singer/login");
  const signedIn = await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(signedIn.status, 200);
  for (const page of ["/plan-view", "/master-bank"]) {
    assert.equal((await singer.get(page)).headers["x-bp-personal"], "1", `${page} is personal for a signed-in singer`);
  }

  const admin = request.agent(app);
  const form = await admin.get("/admin-login");
  await admin.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: csrfOf(form.text)
  });
  for (const page of ["/plan-view", "/master-bank", "/admin"]) {
    assert.equal((await admin.get(page)).headers["x-bp-personal"], "1", `${page} is personal for an admin`);
  }
});

// What the service worker keeps for offline use changed in release plan S5: a singer's pages are kept on their own
// phone (emptied when someone else signs in there or they sign out), an admin's never. Those rules are tested in
// tests/releaseOffline.test.js, against X-BP-Who, which the server sends with X-BP-Personal.
