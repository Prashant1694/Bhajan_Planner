// Phase 4 (speed and native feel) checks on the server: each test names the audit task it proves. The app
// shell's own behaviour (refresh, offline, Back, updates) is checked in a real browser (see the plan).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

const ROOT = path.join(__dirname, "..");
let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

test("P4.5: every answer names the build, and the shell page the build it came from", async () => {
  const { APP_VERSION } = require("../services/appVersion");
  assert.ok(APP_VERSION.length > 0);
  const api = await request(app).get("/api/live-stream/status");
  assert.equal(api.headers["x-app-version"], APP_VERSION);
  const page = await request(app).get("/plan-view");
  assert.equal(page.headers["x-app-version"], APP_VERSION);
  // (The shell page's <meta name="bp-app-version"> is checked in a real browser: tests do not wrap pages in
  // the shell. The view reads it from res.locals.appVersion.)
  const shell = fs.readFileSync(path.join(ROOT, "views/app-shell.ejs"), "utf8");
  assert.match(shell, /<meta name="bp-app-version" content="<%= typeof appVersion !== 'undefined' \? appVersion : '' %>">/);
});

test("P4.6: the app shell loading a page ahead of a tap is not counted as a visit", async () => {
  const ActivityLog = require("../models/ActivityLog");
  const { flushActivityBuffer } = require("../middleware/activityTracker");
  await flushActivityBuffer();
  const before = await ActivityLog.count({ where: { page_url: "/bulletins" } });
  await request(app).get("/bulletins").set("X-App-Shell", "1").set("X-Purpose", "prefetch").set("X-Forwarded-For", "10.46.0.1");
  await request(app).get("/bulletins").set("Sec-Purpose", "prefetch").set("X-Forwarded-For", "10.46.0.2");
  await flushActivityBuffer();
  assert.equal(await ActivityLog.count({ where: { page_url: "/bulletins" } }), before, "prefetches are not visits");
  await request(app).get("/bulletins").set("X-App-Shell", "1").set("X-Forwarded-For", "10.46.0.3");
  await flushActivityBuffer();
  assert.equal(await ActivityLog.count({ where: { page_url: "/bulletins" } }), before + 1, "a real visit still is");
});

test("P4.6: prefetch waits for a press or a 100 ms hover, loads no stylesheet, and inactive panes are not drawn", () => {
  const router = fs.readFileSync(path.join(ROOT, "public/js/app-shell-router.js"), "utf8");
  const intent = router.slice(router.indexOf("function bindNavIntent"), router.indexOf("async function navigate("));
  assert.ok(!/addEventListener\("touchstart", onIntent/.test(intent), "no prefetch on every touchstart");
  assert.ok(!/addEventListener\("pointerenter", onIntent/.test(intent), "no prefetch on every hover");
  assert.match(intent, /setTimeout\(\(\) => onIntent\(e\), 100\)/);
  const prefetch = router.slice(router.indexOf("function prefetchRoute("), router.indexOf("function prefetchTab("));
  assert.match(prefetch, /"X-Purpose": "prefetch"/);
  assert.ok(!/ensureStylesheet\(/.test(prefetch), "no stylesheet on a prefetch");
  const css = fs.readFileSync(path.join(ROOT, "public/css/sandhya/shell.css"), "utf8").replace(/\r\n/g, "\n");
  const pane = css.match(/\n\.sd-shell \.shell-pane \{([\s\S]*?)\n\}/)[1];
  assert.match(pane, /content-visibility: hidden;/);
  assert.match(pane, /visibility: hidden;/);
  assert.ok(!/display: none;/.test(pane), "the layout of an inactive pane is kept");
});

function extractCsrf(html) {
  const meta = String(html).match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = String(html).match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

test("P4.9: a signed-in visitor's session row is not written on every request", async () => {
  const bcrypt = require("bcrypt");
  const Singer = require("../models/Singer");
  const sequelize = require("../config/database");
  const { invalidateSingerCache } = require("../services/catalogCache");
  const singer = await Singer.create({ name: "P49 Touch Singer", gender: "Female", pin: await bcrypt.hash("4826", 10), pin_set_at: new Date() });
  invalidateSingerCache();
  const agent = request.agent(app).set("X-Forwarded-For", "10.49.0.1");
  const page = await agent.get("/singer/login");
  const login = await agent
    .post("/api/singer/login")
    .set("X-CSRF-Token", extractCsrf(page.text))
    .set("Accept", "application/json")
    .send({ singer_id: singer.id, pin: "4826" });
  assert.equal(login.status, 200, login.text);
  const expiresOf = async () => (await sequelize.query("SELECT sid, expires FROM Sessions"))[0];
  await agent.get("/plan-view");
  const first = await expiresOf();
  await new Promise((r) => setTimeout(r, 60));
  await agent.get("/plan-view");
  await agent.get("/bulletins");
  const later = await expiresOf();
  assert.deepEqual(later, first, "no write: the expiry moves at most every 15 minutes");
});

test("P4.9: the admin sidebar counts are made for whole admin pages only, and kept for 30 s", async (t) => {
  const BhajanReport = require("../models/BhajanReport");
  const { __resetAdminCounts } = require("../app");
  const agent = request.agent(app).set("X-Forwarded-For", "10.49.0.2");
  const loginPage = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(loginPage.text)
  });
  assert.equal(res.status, 200);
  const counts = t.mock.method(BhajanReport, "count");
  __resetAdminCounts();
  await agent.get("/admin/notifications/unread-count").set("Accept", "application/json");
  await agent.get("/admin/audit-log").set("Accept", "application/json");
  assert.equal(counts.mock.callCount(), 0, "no counting for an admin JSON request");
  await agent.get("/admin");
  assert.equal(counts.mock.callCount(), 1, "counted for a whole admin page");
  await agent.get("/admin/singers");
  assert.equal(counts.mock.callCount(), 1, "and kept for the next page");
});

test("P4.9: the history page's stemmed titles are built once with the catalog", async () => {
  const { getMasterCatalog } = require("../services/catalogCache");
  const catalog = await getMasterCatalog();
  assert.ok(catalog.byStemmedTitle instanceof Map);
  assert.ok(catalog.byStemmedTitle.size > 0);
  const analytics = fs.readFileSync(path.join(ROOT, "controllers/analyticsController.js"), "utf8");
  assert.match(analytics, /const stemmedMap = catalog\.byStemmedTitle;/);
  const page = await request(app).get("/database").set("X-Forwarded-For", "10.49.0.3");
  assert.equal(page.status, 200);
});

// The service worker's push and notification-click handlers, run in a sandbox with fake clients.
function loadServiceWorker() {
  const vm = require("node:vm");
  const src = fs.readFileSync(path.join(ROOT, "public/sw.js"), "utf8");
  const handlers = {};
  const shown = [];
  const opened = [];
  const sw = {
    location: new URL("https://bp.example/sw.js"),
    addEventListener: (type, fn) => {
      handlers[type] = fn;
    },
    registration: {
      showNotification: async (title, options) => {
        shown.push({ title, options });
      }
    },
    clients: {
      list: [],
      matchAll: async () => sw.clients.list,
      openWindow: async (url) => {
        opened.push(url);
        return null;
      },
      claim: async () => {}
    },
    skipWaiting: () => {}
  };
  vm.runInContext(src, vm.createContext({ self: sw, URL, console, setTimeout, clearTimeout }));
  return { handlers, shown, opened, sw };
}

function fakeClient(url, { focused = false, visible = true } = {}) {
  return {
    url,
    focused,
    visibilityState: visible ? "visible" : "hidden",
    messages: [],
    focusCalls: 0,
    navigatedTo: null,
    async focus() {
      this.focusCalls += 1;
      return this;
    },
    postMessage(message) {
      this.messages.push(message);
    },
    async navigate(target) {
      this.navigatedTo = target;
      return this;
    }
  };
}

async function fire(handler, event) {
  let pending = null;
  event.waitUntil = (promise) => {
    pending = promise;
  };
  handler(event);
  await pending;
}

const pushEvent = () => ({ data: { json: () => ({ title: "New plan", body: "Tonight's plan is out", url: "/plan-view" }) } });

test("P4.13: a push while the app is in front is shown without sound or vibration; otherwise as before", async () => {
  const front = loadServiceWorker();
  const app1 = fakeClient("https://bp.example/plan-view", { focused: true });
  front.sw.clients.list = [app1];
  await fire(front.handlers.push, pushEvent());
  assert.equal(front.shown.length, 1, "always shown (Safari on iPhone ends a subscription whose pushes show none)");
  assert.equal(front.shown[0].options.silent, true);
  assert.equal(front.shown[0].options.renotify, false);
  assert.equal("vibrate" in front.shown[0].options, false);
  assert.equal(app1.messages[0].type, "BP_PUSH_RECEIVED");

  const back = loadServiceWorker();
  back.sw.clients.list = [fakeClient("https://bp.example/plan-view", { focused: false, visible: false })];
  await fire(back.handlers.push, pushEvent());
  assert.equal(back.shown[0].options.silent, false);
  assert.deepEqual(Array.from(back.shown[0].options.vibrate), [200, 100, 200]);
});

test("P4.13: a notification tap goes to a page with the app's router, not to an admin page", async () => {
  const notification = { close() {}, data: { url: "/plan-view" } };

  const both = loadServiceWorker();
  const admin = fakeClient("https://bp.example/admin/singers", { focused: true });
  const shell = fakeClient("https://bp.example/master-bank");
  both.sw.clients.list = [admin, shell];
  await fire(both.handlers.notificationclick, { notification });
  assert.equal(shell.focusCalls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(shell.messages)), [{ type: "BP_NAVIGATE", url: "/plan-view" }]);
  assert.equal(admin.focusCalls, 0);
  assert.equal(admin.messages.length, 0);

  const adminOnly = loadServiceWorker();
  const lone = fakeClient("https://bp.example/admin", { focused: true });
  adminOnly.sw.clients.list = [lone];
  await fire(adminOnly.handlers.notificationclick, { notification });
  assert.equal(lone.navigatedTo, "https://bp.example/plan-view", "the page it focuses loads the target");
  assert.equal(lone.focusCalls, 1);
  assert.deepEqual(adminOnly.opened, []);

  const none = loadServiceWorker();
  await fire(none.handlers.notificationclick, { notification });
  assert.deepEqual(none.opened, ["https://bp.example/plan-view"]);
});

test("P4.8: one haptics module; no click sound by default; native-ui and script.js keep no second observer or drag", () => {
  const haptics = fs.readFileSync(path.join(ROOT, "public/js/haptics.js"), "utf8");
  assert.match(haptics, /var isSoundEnabled = false;/);
  const nativeUi = fs.readFileSync(path.join(ROOT, "public/js/native-ui.js"), "utf8");
  assert.doesNotMatch(nativeUi, /window\.BPHaptics\s*=/);
  const script = fs.readFileSync(path.join(ROOT, "public/js/script.js"), "utf8");
  assert.doesNotMatch(script, /new MutationObserver/);
  assert.doesNotMatch(script, /dataset\.dragEnhanced/, "the second drag-to-dismiss is gone");
});

test("P4.6: the Songbook page carries no catalog; the versioned catalog URL is cached for good", async () => {
  const { getMasterCatalog, invalidateMasterCache } = require("../services/catalogCache");
  const MasterBhajan = require("../models/MasterBhajan");
  await MasterBhajan.create({ title: "P46 Versioned Catalog Bhajan", deity: "Ganesha", tempo: "Medium", is_active: true });
  invalidateMasterCache();
  const page = await request(app).get("/master-bank").set("X-Forwarded-For", "10.46.0.1");
  assert.equal(page.status, 200);
  const tag = page.text.match(/<script id="allMasterBhajansData" type="application\/json" data-src="\/api\/master-bhajans\/catalog\.json\?v=([0-9a-f]{16})"><\/script>/);
  assert.ok(tag, "an empty data tag naming the versioned catalog");
  const version = tag[1];
  const catalog = await getMasterCatalog();
  assert.equal(version, catalog.catalogVersion);

  const current = await request(app).get(`/api/master-bhajans/catalog.json?v=${version}`);
  assert.equal(current.status, 200);
  assert.match(current.headers["cache-control"], /immutable/);
  assert.ok(current.body.bhajans.some((b) => b.title === "P46 Versioned Catalog Bhajan"));
  const plain = await request(app).get("/api/master-bhajans/catalog.json");
  assert.match(plain.headers["cache-control"], /max-age=300/);
  assert.deepEqual(plain.body, current.body);
  const old = await request(app).get("/api/master-bhajans/catalog.json?v=0000000000000000");
  assert.match(old.headers["cache-control"], /max-age=300/, "an old version's URL is not cached for good");

  // A change to the catalog is a new version (the page then asks for a new URL).
  await MasterBhajan.create({ title: "P46 Second Catalog Bhajan", deity: "Ganesha", tempo: "Fast", is_active: true });
  invalidateMasterCache();
  const after = await getMasterCatalog();
  assert.notEqual(after.catalogVersion, version);
});
