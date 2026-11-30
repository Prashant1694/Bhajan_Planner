// Phase 6 (functional bugs by module) checks: each test names the audit task it proves.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const request = require("supertest");
const { setupTestDb } = require("./setup");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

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

async function loginAdmin(ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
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

// public/js/notifications.js in a sandbox: a browser whose notification permission is granted, a signed-in singer
// without a push subscription on the server, and a push manager that records each subscribe.
function loadNotifications(local = {}) {
  const store = new Map(Object.entries(local));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  const sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  let subscribes = 0;
  const subscription = {
    endpoint: "https://push.example/endpoint-1",
    options: { applicationServerKey: null },
    toJSON() {
      return { endpoint: this.endpoint, keys: { p256dh: "p", auth: "a" } };
    },
    unsubscribe: async () => true
  };
  const pushManager = {
    getSubscription: async () => null,
    subscribe: async () => {
      subscribes += 1;
      return subscription;
    }
  };
  const fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("/api/notifications/subscription-status")) {
      return { ok: true, json: async () => ({ vapidConfigured: true, subscribed: false, hasSessionSinger: true, hasNativePush: false }) };
    }
    if (u === "/api/notifications/vapid-key") return { ok: true, json: async () => ({ publicKey: "BPkey" }) };
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  const Notification = { permission: "granted", requestPermission: async () => "granted" };
  const location = { hostname: "localhost", pathname: "/", search: "" };
  const navigator = {
    userAgent: "Mozilla/5.0 (Linux; Android 14)",
    serviceWorker: { ready: Promise.resolve({ pushManager }), addEventListener() {} }
  };
  const window = {
    location,
    isSecureContext: true,
    Notification,
    PushManager: function PushManager() {},
    navigator,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    addEventListener() {},
    matchMedia: () => ({ matches: false })
  };
  const document = {
    readyState: "loading",
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}
  };
  const context = vm.createContext({
    window,
    navigator,
    document,
    localStorage,
    sessionStorage,
    fetch,
    location,
    Notification,
    URLSearchParams,
    Uint8Array,
    console,
    setTimeout,
    clearTimeout,
    crypto: { randomUUID: () => "11111111-2222-4333-8444-555555555555" }
  });
  vm.runInContext(read("public/js/notifications.js"), context);
  return { push: window.BPPush, store, subscribes: () => subscribes };
}

test("P6.7: after 'Disable notifications' on a device, a page load does not subscribe it again", async () => {
  const fresh = loadNotifications();
  await fresh.push.autoSyncIfGranted();
  assert.equal(fresh.subscribes(), 1, "without an opt-out, a granted permission is synced as before");

  const optedOut = loadNotifications({ bp_push_opted_out: "1" });
  await optedOut.push.autoSyncIfGranted();
  assert.equal(optedOut.subscribes(), 0, "an opt-out is respected");

  // An explicit "Enable" (a subscribe that may ask for permission) ends the opt-out.
  const res = await optedOut.push.subscribeDevice({ requestPermission: true });
  assert.equal(res.ok, true);
  assert.equal(optedOut.store.has("bp_push_opted_out"), false);
  await optedOut.push.autoSyncIfGranted();
  assert.equal(optedOut.subscribes(), 2, "and syncing works again");

  const settings = read("views/notification-settings.ejs");
  assert.match(settings, /window\.BPPush\.setOptedOut\(true\)/, "the settings page's Disable sets the opt-out");
});

test("P6.12: a whole year's Diwali import (well over 100 KB) goes through; over 2 MB is a JSON 413", async () => {
  const { agent, csrf } = await loginAdmin("10.61.2.1");
  const models = require("../models/diwaliModels");
  await models.DiwaliEvent.create({ year: 2031, name: "Diwali 2031", status: "Active" });
  const participants = [];
  for (let i = 1; i <= 400; i++) {
    participants.push({
      lead_name: `Lead ${i} ${"x".repeat(30)}`,
      partner_name: `Partner ${i}`,
      gender: i % 2 ? "Gents" : "Ladies",
      remarks: "",
      bhajans: [1, 2].map((k) => ({ bhajan_title: `Bhajan ${i}-${k} ${"Om Sai Ram ".repeat(12)}`, scale: "C", shruti: "5P" }))
    });
  }
  const body = { year: 2031, participants };
  assert.ok(JSON.stringify(body).length > 120 * 1024, "the request is well over the old 100 KB limit");
  const ok = await agent.post("/admin/diwali/import/confirm").set("X-CSRF-Token", csrf).set("Accept", "application/json").send(body);
  assert.equal(ok.status, 200, String(ok.text).slice(0, 200));
  assert.equal(ok.body.success, true);
  assert.equal(ok.body.createdParticipantsCount, 400);

  const huge = { year: 2031, participants: [{ lead_name: "A", partner_name: "B", gender: "Gents", remarks: "z".repeat(2200 * 1024), bhajans: [] }] };
  const tooBig = await agent.post("/admin/diwali/import/confirm").set("X-CSRF-Token", csrf).set("Accept", "application/json").send(huge);
  assert.equal(tooBig.status, 413);
  assert.match(String(tooBig.headers["content-type"]), /json/, "the page can read why");

  // Everywhere else the 100 KB limit stands.
  const other = await agent.post("/admin/diwali/participant/create").set("X-CSRF-Token", csrf).set("Accept", "application/json").send(body);
  assert.equal(other.status, 413);
});

test("P6.1: the Mark form refuses a date that does not exist, and a singer's date that is not open", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const mb = await MasterBhajan.findOne({ where: { deity: "Ganesha", is_active: true } });
  const form = (sessionDate) => ({
    session_date: sessionDate,
    singer_name: "Test Singer",
    gender: "Male",
    deity: "Ganesha",
    title: mb.title,
    master_bhajan_id: mb.id,
    speed: "Medium",
    scale: "5"
  });

  const singer = request.agent(app).set("X-Forwarded-For", "10.61.1.1");
  const loginPage = await singer.get("/singer/login");
  await singer.post("/api/singer/login").set("X-CSRF-Token", extractCsrf(loginPage.text)).send({ singer_id: 1, pin: "1234" });
  const page = await singer.get("/submit-form");
  const csrf = extractCsrf(page.text);

  const impossible = await singer.post("/submit-form").set("X-CSRF-Token", csrf).type("form").send(form("2027-02-31"));
  assert.equal(impossible.status, 400);
  assert.match(impossible.text, /does not exist/);

  const closed = await singer.post("/submit-form").set("X-CSRF-Token", csrf).type("form").send(form("2026-10-15"));
  assert.equal(closed.status, 400);
  assert.match(closed.text, /Session Not Open/);

  // An admin may still mark a past session.
  const { agent: admin, csrf: adminCsrf } = await loginAdmin("10.61.1.2");
  const past = await admin.post("/submit-form").set("X-CSRF-Token", adminCsrf).type("form").send(form("2026-10-15"));
  assert.doesNotMatch(past.text || "", /Session Not Open|does not exist/);
});

test("P6.2: an emptied deity-rule field means the default; bad numbers get a clear answer; a null limit blocks nothing", async () => {
  const DeityRule = require("../models/DeityRule");
  const { agent, csrf } = await loginAdmin("10.61.3.1");
  const post = (rules) =>
    agent.post("/admin/update-rules").set("X-CSRF-Token", csrf).set("Accept", "application/json").send({ date: "default", rules });

  const saved = await post([{ deity_name: "Ganesha", min_required: null, max_allowed: null }]);
  assert.equal(saved.status, 200, saved.text);
  const ganesha = await DeityRule.findOne({ where: { session_date: "default", deity_name: "Ganesha" } });
  assert.equal(ganesha.min_required, 0);
  assert.equal(ganesha.max_allowed, 2, "an empty field is the default, not null");

  const tooMany = await post([{ deity_name: "Ganesha", min_required: 0, max_allowed: 150 }]);
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /0 to 99/);
  const backwards = await post([{ deity_name: "Sai", min_required: 3, max_allowed: 1 }]);
  assert.equal(backwards.status, 400);
  assert.match(backwards.body.error, /cannot be more than/);
  const unknown = await post([{ deity_name: "Nobody", min_required: 0, max_allowed: 2 }]);
  assert.equal(unknown.status, 400);

  // A null limit already in the database (saved before this fix) no longer counts the deity as full.
  const { getAvailableDates, ruleLimits } = require("../services/plannerService");
  assert.deepEqual(ruleLimits({ min_required: null, max_allowed: null }), { min: 0, max: 2 });
  const openDate = Array.from((await getAvailableDates()).dates.keys()).sort()[0];
  await DeityRule.destroy({ where: { session_date: openDate } });
  for (const deity of ["Ganesha", "Guru", "Mata", "SarvaDharma", "Sai", "Shiva", "Krishna", "Rama", "Narayana", "Vitthala", "Hanuman"]) {
    await DeityRule.create({ session_date: openDate, deity_name: deity, min_required: 0, max_allowed: deity === "Shiva" ? null : 2 });
  }
  const MasterBhajan = require("../models/MasterBhajan");
  const mb = await MasterBhajan.findOne({ where: { deity: "Shiva", is_active: true } });
  const singer = request.agent(app).set("X-Forwarded-For", "10.61.3.2");
  const loginPage = await singer.get("/singer/login");
  await singer.post("/api/singer/login").set("X-CSRF-Token", extractCsrf(loginPage.text)).send({ singer_id: 1, pin: "1234" });
  const page = await singer.get(`/submit-form?session_date=${openDate}`);
  const res = await singer
    .post("/submit-form")
    .set("X-CSRF-Token", extractCsrf(page.text))
    .type("form")
    .send({ session_date: openDate, deity: "Shiva", title: mb.title, master_bhajan_id: mb.id, speed: "Medium", scale: "5" });
  assert.equal(res.status, 302, String(res.text).slice(0, 300));
  assert.match(res.headers.location, /success=true/);
});

test("P6.3: Copy Session does not copy a title the target already has (copying twice made two of each)", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const base = { singer_name: "Copy Singer", gender: "Male", speed: "Medium", scale: "5" };
  await BhajanSubmission.bulkCreate([
    { ...base, session_date: "2026-08-06", deity: "Ganesha", title: "Copy Test Gajanana", list_order: 1 },
    { ...base, session_date: "2026-08-06", deity: "Sai", title: "Copy Test Sai Ram", list_order: 2 },
    { ...base, session_date: "2026-08-06", deity: "Shiva", title: "Copy Test Shambho", list_order: 3 },
    { ...base, session_date: "2026-08-13", deity: "Sai", title: "copy test sai ram", list_order: 1 }
  ]);
  const { agent, csrf } = await loginAdmin("10.61.4.1");
  const copy = () =>
    agent.post("/admin/copy-session").set("X-CSRF-Token", csrf).type("form").send({ source_date: "2026-08-06", target_date: "2026-08-13" });
  assert.equal((await copy()).status, 302);
  const titles = async () => (await BhajanSubmission.findAll({ where: { session_date: "2026-08-13" } })).map((s) => s.title).sort();
  assert.deepEqual(await titles(), ["Copy Test Gajanana", "Copy Test Shambho", "copy test sai ram"]);
  assert.equal((await copy()).status, 302);
  assert.equal((await titles()).length, 3, "a second copy adds nothing");
});

test("P6.8: a bulletin's expiry shows as it was set and does not move when the bulletin is saved again", async () => {
  const Bulletin = require("../models/Bulletin");
  const { agent, csrf } = await loginAdmin("10.61.5.1");
  const fields = { title: "Expiry check", content: "Practice on Saturday.", category: "event", status: "published", expires_at: "2026-12-05T19:00" };
  const created = await agent.post("/admin/bulletins").set("X-CSRF-Token", csrf).type("form").send(fields);
  assert.ok([200, 302].includes(created.status), String(created.status));
  const bulletin = await Bulletin.findOne({ where: { title: "Expiry check" } });
  const stored = new Date(bulletin.expires_at).getTime();
  assert.equal(stored, new Date("2026-12-05T19:00:00+05:30").getTime(), "19:00 in India");

  const form = await agent.get(`/admin/bulletins/${bulletin.id}/edit`);
  const shown = (String(form.text).match(/name="expires_at"\s+value="([^"]*)"/) || [])[1];
  assert.equal(shown, "2026-12-05T19:00", "the form shows the time that was set (it showed UTC: 13:30)");

  for (let i = 0; i < 2; i++) {
    const saved = await agent.post(`/admin/bulletins/${bulletin.id}`).set("X-CSRF-Token", csrf).type("form").send({ ...fields, expires_at: shown });
    assert.ok([200, 302].includes(saved.status), String(saved.status));
  }
  await bulletin.reload();
  assert.equal(new Date(bulletin.expires_at).getTime(), stored, "two saves later the expiry has not moved");
});

test("P6.10: a ticket's singer is notified only when the reply or the status changes", async (t) => {
  const BhajanReport = require("../models/BhajanReport");
  const notificationService = require("../services/notificationService");
  const sent = t.mock.method(notificationService, "createPersonalized", async () => ({}));
  const report = await BhajanReport.create({
    ticket_code: "REP-P610TEST",
    report_type: "general",
    bhajan_title: "A bhajan",
    categories: "[]",
    description: "x",
    reporter_name: "R",
    singer_id: 1,
    status: "pending"
  });
  const { agent, csrf } = await loginAdmin("10.61.6.1");
  const save = (body) => agent.post(`/admin/reports/${report.id}/update`).set("X-CSRF-Token", csrf).set("Accept", "application/json").send(body);

  assert.equal((await save({ status: "under_review", admin_response: "Thank you, we are checking." })).status, 200);
  assert.equal(sent.mock.callCount(), 1, "a new reply notifies");
  await report.reload();
  assert.equal(report.user_viewed_reply, false);
  await report.update({ user_viewed_reply: true }); // the singer read it

  assert.equal((await save({ status: "under_review", admin_response: "Thank you, we are checking.", admin_notes: "internal only" })).status, 200);
  assert.equal(sent.mock.callCount(), 1, "saving an internal note does not notify again");
  await report.reload();
  assert.equal(report.user_viewed_reply, true, "and the reply stays read");

  assert.equal((await save({ status: "resolved", admin_response: "Thank you, we are checking." })).status, 200);
  assert.equal(sent.mock.callCount(), 2, "a new status notifies");
});

test("P6.6: paths with no route of their own are not in the shell's tab maps", () => {
  const app = read("app.js");
  const map = app.slice(app.indexOf("const SHELL_TAB_MAP = {"), app.indexOf("};", app.indexOf("const SHELL_TAB_MAP = {")));
  assert.ok(!map.includes("/session-select") && !map.includes("/submission-status"));
  const router = read("public/js/app-shell-router.js");
  assert.ok(!router.includes('"/session-select"') && !router.includes('"/submission-status"'));
});
