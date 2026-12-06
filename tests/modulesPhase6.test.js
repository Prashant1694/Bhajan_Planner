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

  // The reminders page's script (redesign R2.7).
  const settings = read("public/js/reminders.js");
  assert.match(settings, /window\.BPPush\.setOptedOut\(true\)/, "the reminders page's Turn off sets the opt-out");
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

test("P6.9: the edit-admin form's password is saved, and after an error the form keeps what was typed", async () => {
  const bcrypt = require("bcrypt");
  const AdminUser = require("../models/AdminUser");
  const target = await AdminUser.create({
    username: "p69admin",
    display_name: "P69 Admin",
    password_hash: await bcrypt.hash("Old-Password-2026", 10),
    role: "admin",
    is_active: true,
    singer_id: 1
  });
  const { agent, csrf } = await loginAdmin("10.61.7.1");
  const base = { _csrf: csrf, display_name: "P69 Admin", title: "", username: "p69admin", google_email: "", role: "admin", singer_id: "1" };

  const saved = await agent.post(`/admin/admin-users/${target.id}`).type("form").send({ ...base, password: "Prasanthi-Nilayam-2026" });
  assert.equal(saved.status, 302, String(saved.text).slice(0, 200));
  const other = request.agent(app).set("X-Forwarded-For", "10.61.7.2");
  const page = await other.get("/admin-login");
  const login = await other.post("/admin-login").type("form").send({ username: "p69admin", password: "Prasanthi-Nilayam-2026", _csrf: extractCsrf(page.text) });
  assert.equal(login.status, 200, "the new password signs in");
  assert.match(String(login.text), /\/admin|Dashboard/i);

  const weak = await agent.post(`/admin/admin-users/${target.id}`).type("form").send({ ...base, password: "short" });
  assert.equal(weak.status, 400);
  assert.match(weak.text, /at least 10 characters/);

  // A username that is taken: the form comes back with the typed name and the newly chosen singer.
  const clash = await agent
    .post(`/admin/admin-users/${target.id}`)
    .type("form")
    .send({ ...base, display_name: "Typed Name", username: process.env.SUPER_ADMIN_USER, singer_id: "2" });
  assert.equal(clash.status, 400);
  assert.match(clash.text, /value="Typed Name"/);
  assert.match(clash.text, /<option value="2"\s+selected/);
});

test("P6.4: Analytics counts each deity a combined value names, under its usual name", async () => {
  const { deityNamesOf, canonicalDeityName } = require("../services/helpers");
  assert.deepEqual(deityNamesOf("Ganesha, Mata, Shiva"), ["Ganesha", "Mata", "Shiva"]);
  assert.deepEqual(deityNamesOf("Anjaneya & Rama"), ["Hanuman", "Rama"]);
  assert.equal(canonicalDeityName("Devi"), "Mata");
  assert.equal(canonicalDeityName("Someone Else"), null);

  const BhajanSubmission = require("../models/BhajanSubmission");
  const base = { singer_name: "Deity Count Singer", gender: "Female", speed: "Medium", scale: "5", session_date: "2026-07-02" };
  await BhajanSubmission.bulkCreate([
    { ...base, deity: "Hanuman, Rama", title: "P64 Combined One" },
    { ...base, deity: "Ganesha, Mata, Shiva", title: "P64 Combined Two" }
  ]);
  const { agent } = await loginAdmin("10.61.8.1");
  const page = await agent.get("/admin/analytics?range=all&refresh=1");
  assert.equal(page.status, 200);
  // The deity card only (redesign R4.4: a bar per deity, its name beside it).
  const html = String(page.text);
  const start = html.indexOf('id="byDeityTitle"');
  const card = html.slice(start, html.indexOf('id="byRaagTitle"', start));
  const names = Array.from(card.matchAll(/<span class="sd-bars__name">([^<]+)<\/span>/g)).map((m) => m[1]);
  assert.ok(names.includes("Hanuman") && names.includes("Rama") && names.includes("Mata"), names.join(" | "));
  assert.ok(!names.some((n) => n.includes(",")), "no combined value shows as a deity of its own");
  const count = Number((card.match(/(\d+) deities, largest first/) || [])[1]);
  assert.equal(count, new Set(names).size);
});

test("P6.0: a heartbeat waits for the next flush, which writes the batch in one transaction; leaving cancels it", async (t) => {
  const UserPresence = require("../models/UserPresence");
  const sequelize = require("../config/database");
  const { flushActivityBuffer } = require("../middleware/activityTracker");
  await flushActivityBuffer();
  const visitor = request.agent(app).set("X-Forwarded-For", "10.61.9.1");
  await visitor.get("/bulletins"); // gets a visitor id (and is itself buffered)
  await flushActivityBuffer();
  const page = await visitor.get("/bulletins");
  const csrf = extractCsrf(page.text);
  await flushActivityBuffer();
  await UserPresence.destroy({ where: {} });

  // Counted from before the heartbeat: the 5-second timer may run the flush first (a slow CI runner), and the flush
  // below then waits for it; either way the batch is one transaction.
  const transactions = t.mock.method(sequelize, "transaction");
  const beat = await visitor.post("/api/activity/heartbeat").set("X-CSRF-Token", csrf).send({ page: "/plan-view" });
  assert.equal(beat.status, 200);
  const before = transactions.mock.callCount();
  if (before === 0) assert.equal(await UserPresence.count(), 0, "not written by the heartbeat itself");
  await flushActivityBuffer();
  assert.equal(transactions.mock.callCount(), 1, "one transaction for the batch");
  transactions.mock.restore();
  const row = await UserPresence.findOne();
  assert.ok(row && row.current_page === "/plan-view", "written by the flush");

  // A heartbeat still waiting when the visitor leaves does not mark them online afterwards.
  await visitor.post("/api/activity/heartbeat").set("X-CSRF-Token", csrf).send({ page: "/master-bank" });
  await visitor.post("/api/activity/offline").set("X-CSRF-Token", csrf).send({});
  await flushActivityBuffer();
  await row.reload();
  assert.ok(new Date(row.last_seen_at).getTime() < Date.now() - 60 * 60 * 1000, "still offline after the flush");
});

test("P6.0: the history page reuses its model until something it shows changes", async (t) => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const sequelize = require("../config/database");
  const base = { singer_name: "Archive Singer", gender: "Male", deity: "Sai", speed: "Medium", scale: "5", session_date: "2026-06-04" };
  await BhajanSubmission.create({ ...base, title: "P60 Archive First" });
  const visit = () => request(app).get("/database").set("X-Forwarded-For", "10.61.10.1");
  const first = await visit();
  assert.equal(first.status, 200);
  assert.match(first.text, /P60 Archive First/);

  const reads = t.mock.method(BhajanSubmission, "findAll");
  assert.match((await visit()).text, /P60 Archive First/);
  assert.equal(reads.mock.callCount(), 0, "a second visit reuses the model");

  const second = await BhajanSubmission.create({ ...base, title: "P60 Archive Second" });
  assert.match((await visit()).text, /P60 Archive Second/, "a new entry shows at once");
  assert.equal(reads.mock.callCount(), 1);

  await sequelize.transaction(async (transaction) => {
    await second.update({ title: "P60 Archive Corrected" }, { transaction });
    await visit(); // a visit while the change is not yet committed
  });
  assert.match((await visit()).text, /P60 Archive Corrected/, "a committed edit shows on the next visit");
});

test("P6.13 and P6.14: the Excel import reads real-world sheets, keeps a pair together, and a re-import adds nothing twice", async () => {
  const ExcelJS = require("exceljs");
  const importService = require("../services/diwaliImportService");
  const models = require("../models/diwaliModels");
  const MasterBhajan = require("../models/MasterBhajan");
  await MasterBhajan.create({ title: "P613 Pitch Bhajan", deity: "Sai", shruti: "5", shruti_female: "2", is_active: true });

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Ladies Group");
  ws.addRow(["Diwali Bhajans 2032"]); // a title above the table
  ws.addRow([]);
  ws.addRow(["S. No.", "Singer Name", "Co-Singer", "Song Title", "Pitch", "Gender"]);
  ws.addRow([1, null, "Partner One", "P613 Song A", "4", "Male"]);
  ws.getCell("B4").value = { richText: [{ text: "Lead " }, { font: { bold: true }, text: "Rich" }] };
  ws.addRow([2, "", "", "P613 Song B", "", ""]); // the same pair, continued
  ws.addRow([3, "Lead Two", "Partner Two", "P613 Pitch Bhajan", "", ""]); // ladies by the sheet's name
  ws.addRow([4, "Lead Rich", "Partner One", "P613 Song C", "", "M"]); // the first pair again, further down
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());

  const preview = await importService.parseExcelBuffer(buffer);
  const pairs = preview.participants.map((p) => `${p.lead_name}/${p.partner_name}/${p.gender}:${p.bhajans.map((b) => b.bhajan_title).join(",")}`);
  assert.deepEqual(pairs, [
    "Lead Rich/Partner One/Gents:P613 Song A,P613 Song B,P613 Song C",
    "Lead Two/Partner Two/Ladies:P613 Pitch Bhajan"
  ]);
  const ladiesPitch = preview.participants[1].bhajans[0];
  assert.equal(ladiesPitch.scale, "2", "the ladies' pitch from the Master Bank");
  assert.equal(ladiesPitch.pitchFromCatalog, true);

  // The admin changes the second pair to Gents in the preview: the catalog pitch follows.
  preview.participants[1].gender = "Gents";
  const event = await models.DiwaliEvent.create({ year: 2032, name: "Diwali 2032", status: "Active" });
  const first = await importService.commitImport(event.id, preview.participants);
  assert.equal(first.createdParticipantsCount, 2);
  assert.equal(first.createdBhajansCount, 4);
  const pitched = await models.DiwaliParticipantBhajan.findOne({ where: { event_id: event.id, bhajan_title: "P613 Pitch Bhajan" } });
  assert.equal(pitched.scale, "5", "the gents' pitch after the change");

  // Importing the same sheet again: the preview marks it, and nothing is added twice.
  const again = await importService.markExisting(await importService.parseExcelBuffer(buffer), event.id);
  assert.equal(again.participants[0].existing, true);
  assert.equal(again.summary.existingBhajansCount, 3, "the first pair's three bhajans (the second pair is now Gents)");
  again.participants[1].gender = "Gents";
  const second = await importService.commitImport(event.id, again.participants);
  assert.equal(second.createdParticipantsCount, 0);
  assert.equal(second.createdBhajansCount, 0);
  assert.equal(second.skippedBhajansCount, 4);
  assert.equal(await models.DiwaliParticipant.count({ where: { event_id: event.id } }), 2);
});

test("P6.5: online means seen in the last 90 s; a heartbeat's visitor is a guest; availability keeps the dates ahead", async () => {
  const UserPresence = require("../models/UserPresence");
  const { flushActivityBuffer } = require("../middleware/activityTracker");
  await flushActivityBuffer();
  await UserPresence.destroy({ where: {} });
  await UserPresence.bulkCreate([
    { session_id: "p65_recent", username: "Guest Devotee", user_type: "guest", last_seen_at: new Date(Date.now() - 60 * 1000) },
    { session_id: "p65_gone", username: "Guest Devotee", user_type: "guest", last_seen_at: new Date(Date.now() - 120 * 1000) }
  ]);
  const { agent } = await loginAdmin("10.61.11.1");
  const feed = await agent.get("/api/admin/activity-feed").set("Accept", "application/json");
  const online = Object.fromEntries(feed.body.presenceList.map((p) => [p.session_id, p.isOnline]));
  assert.equal(online.p65_recent, true, "a page whose last heartbeat came 60 s ago is online");
  assert.equal(online.p65_gone, false);

  const visitor = request.agent(app).set("X-Forwarded-For", "10.61.11.2");
  const page = await visitor.get("/bulletins");
  await visitor.post("/api/activity/heartbeat").set("X-CSRF-Token", extractCsrf(page.text)).send({ page: "/" });
  await flushActivityBuffer();
  const beats = await UserPresence.findAll({ where: { current_page: "/" } });
  assert.ok(beats.length >= 1 && beats.every((p) => p.user_type === "guest"), beats.map((p) => p.user_type).join(","));

  // Availability: 24 dates already stored (past ones among them); a newly marked Thursday is kept.
  const Singer = require("../models/Singer");
  const { getLocalDateStr } = require("../services/helpers");
  const past = Array.from({ length: 24 }, (_, i) => `2025-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 27) + 1).padStart(2, "0")}`);
  await Singer.update({ unavailable_dates: JSON.stringify(past) }, { where: { id: 1 } });
  const singer = request.agent(app).set("X-Forwarded-For", "10.61.11.3");
  const loginPage = await singer.get("/singer/login");
  await singer.post("/api/singer/login").set("X-CSRF-Token", extractCsrf(loginPage.text)).send({ singer_id: 1, pin: "1234" });
  const hub = await singer.get("/singer/hub");
  const [y, m, d] = getLocalDateStr(new Date()).split("-").map(Number);
  const ahead = getLocalDateStr(new Date(y, m - 1, d + 10, 12));
  const res = await singer.post("/api/singer/availability").set("X-CSRF-Token", extractCsrf(hub.text)).send({ toggle_date: ahead });
  assert.equal(res.status, 200, String(res.text).slice(0, 200));
  assert.deepEqual(res.body.unavailable_dates, [ahead], "past dates dropped, the new one kept");
});

test("P6.5: 'sung recently' looks at the last 30 days up to today, a coming booking is said as one; POST /submit is gone", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const { getLocalDateStr } = require("../services/helpers");
  const [y, m, d] = getLocalDateStr(new Date()).split("-").map(Number);
  const day = (offset) => getLocalDateStr(new Date(y, m - 1, d + offset, 12));
  const base = { singer_name: "Cooldown Singer", gender: "Male", deity: "Sai", speed: "Medium", scale: "5" };
  await BhajanSubmission.create({ ...base, title: "P65 Upcoming Only", session_date: day(5) });
  await BhajanSubmission.create({ ...base, title: "P65 Sung Lately", session_date: day(-10) });
  const upcoming = await request(app).get("/api/check-cooldown?title=" + encodeURIComponent("P65 Upcoming Only")).set("X-Forwarded-For", "10.61.12.1");
  assert.ok(upcoming.body && upcoming.body.upcoming === true, "an upcoming session is a booking, not 'sung recently'");
  const lately = await request(app).get("/api/check-cooldown?title=" + encodeURIComponent("P65 Sung Lately")).set("X-Forwarded-For", "10.61.12.1");
  assert.equal(lately.body && lately.body.session_date, day(-10));
  assert.ok(!lately.body.upcoming);

  const { agent, csrf } = await loginAdmin("10.61.12.2");
  const bulk = await agent.post("/submit").set("X-CSRF-Token", csrf).set("Accept", "application/json").send({ session_date: day(-3), singer_name: "X", bhajans: [{ title: "A", deity: "Sai" }] });
  assert.equal(bulk.status, 404);
});

test("P6.11: a report and the session-audio changes are written to the activity log", async () => {
  const ActivityLog = require("../models/ActivityLog");
  const visitor = request.agent(app).set("X-Forwarded-For", "10.61.13.1");
  const page = await visitor.get("/bulletins");
  const res = await visitor.post("/api/reports/submit").set("X-CSRF-Token", extractCsrf(page.text)).send({
    report_type: "general",
    subject: "P611 Logged Report",
    categories: ["missing_bhajan"],
    description: "Please add this bhajan.",
    reporter_name: "Log Check",
    visitor_id: "vid-p611",
    page_context: "/master-bank"
  });
  assert.equal(res.status, 201);
  const entry = await ActivityLog.findOne({ where: { action: "REPORT_SUBMITTED" }, order: [["id", "DESC"]] });
  assert.ok(entry, "the report is in the activity log");
  assert.match(entry.details, /P611 Logged Report/);
  for (const rel of ["controllers/sessionAudioController.js", "services/r2UploadService.js"]) {
    const src = read(rel);
    const creates = src.split("ActivityLog.create(").slice(1);
    assert.ok(creates.length > 0 && creates.every((c) => /page_url:/.test(c.slice(0, 900))), `${rel}: every entry sets page_url`);
  }
});

test("P6.11: after signing in, an admin lands on the admin page they asked for (only a path on this site)", async () => {
  const visitor = request.agent(app).set("X-Forwarded-For", "10.61.14.1");
  const asked = await visitor.get("/admin/singers");
  assert.equal(asked.status, 302);
  assert.equal(asked.headers.location, "/admin-login?next=%2Fadmin%2Fsingers");
  const form = await visitor.get(asked.headers.location);
  assert.match(form.text, /name="next" value="\/admin\/singers"/);
  const login = await visitor.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    next: "/admin/singers",
    _csrf: extractCsrf(form.text)
  });
  // The hand-off page (redesign R4.7) goes on to the page named here.
  assert.match(login.text, /data-handoff="in" data-target="\/admin\/singers"/);

  const other = request.agent(app).set("X-Forwarded-For", "10.61.14.2");
  const otherForm = await other.get("/admin-login?next=" + encodeURIComponent("https://evil.example/admin"));
  const offsite = await other.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    next: "https://evil.example/admin",
    _csrf: extractCsrf(otherForm.text)
  });
  assert.match(offsite.text, /data-handoff="in" data-target="\/admin"/, "anything else goes to the dashboard");
});

test("P6.5: a locked session is not offered to singers, and opening it says it is closed", async () => {
  const SessionMeta = require("../models/SessionMeta");
  const { getAvailableDates } = require("../services/plannerService");
  const openDate = Array.from((await getAvailableDates()).dates.keys()).sort()[0];
  await SessionMeta.upsert({ session_date: openDate, is_locked: true });
  try {
    const singer = request.agent(app).set("X-Forwarded-For", "10.61.15.1");
    const loginPage = await singer.get("/singer/login");
    await singer.post("/api/singer/login").set("X-CSRF-Token", extractCsrf(loginPage.text)).send({ singer_id: 1, pin: "1234" });
    const direct = await singer.get(`/submit-form?session_date=${openDate}`);
    assert.equal(direct.status, 200, "no silent jump to the history page");
    assert.match(direct.text, /Marking Is Closed for This Session/);
    const form = await singer.get("/submit-form");
    assert.doesNotMatch(form.text, new RegExp(`href="/submit-form\?session_date=${openDate}"`), "the locked date is not offered");
  } finally {
    await SessionMeta.upsert({ session_date: openDate, is_locked: false });
  }
});
