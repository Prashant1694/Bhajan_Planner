// Q6 (audit BRG-4): a stream title with "–", Gujarati or Devanagari must not break listener audio.
// The title went into the icy-name header unchanged; Node rejects such header values, so every
// listener got HTTP 500 and retried every 2.2 s.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const request = require("supertest");
const { setupTestDb } = require("./setup");

test.before(async () => {
  await setupTestDb();
});

const { app } = require("../app");
const liveStreamService = require("../services/liveStreamService");
const { icyName } = require("../controllers/liveStreamController");

function extractCsrf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/);
  return m ? m[1] : "";
}

async function loginAdminAgent(baseUrl) {
  const agent = request.agent(baseUrl);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(page.text)
  });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

test("icy-name is the title in printable ASCII", () => {
  assert.equal(icyName("Guru Purnima – ગુરુ પૂર્ણિમા"), "Guru Purnima");
  assert.equal(icyName("Śiva Bhajans — evening"), "Siva Bhajans - evening");
  assert.equal(icyName("श्री गणेश"), "Live Bhajan Stream");
  assert.equal(icyName(""), "Live Bhajan Stream");
  assert.equal(icyName(undefined), "Live Bhajan Stream");
  assert.equal(icyName("x".repeat(500)), "x".repeat(120));
  for (const title of ["ભજન સંધ્યા – Guru Purnima", "“Sai” ‘Ram’", "Tab\tand\nnewline"]) {
    assert.match(icyName(title), /^[\x20-\x7E]+$/);
  }
});

test("listeners get audio while the title is in Gujarati", async () => {
  const server = http.createServer(app);
  liveStreamService.attachLiveStreamWebSocket(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const { agent, csrf } = await loginAdminAgent(baseUrl);
    const start = await agent
      .post("/api/admin/live-stream/start")
      .set("X-CSRF-Token", csrf)
      .send({ title: "ભજન સંધ્યા – Guru Purnima", bitrate_kbps: 192, access_mode: "public", notify_devotees: false });
    assert.equal(start.status, 200);

    const res = await new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/live-stream/audio`, resolve);
      req.on("error", reject);
    });
    try {
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["content-type"], "audio/mpeg");
      assert.equal(res.headers["icy-name"], "Guru Purnima");
    } finally {
      res.destroy();
    }

    // The status API still shows the real title.
    const status = await request(baseUrl).get("/api/live-stream/status");
    assert.equal(status.body.title, "ભજન સંધ્યા – Guru Purnima");
    await agent.post("/api/admin/live-stream/stop").set("X-CSRF-Token", csrf).send({});
  } finally {
    await liveStreamService.stopStream().catch(() => {});
    liveStreamService.shutdownLiveStream();
    await new Promise((resolve) => server.close(resolve));
  }
});
