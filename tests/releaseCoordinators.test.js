// Release plan S3: the coordinators' fixes before release (the session console, the entry editor, copying a
// session, the singers' roster, the lock checks, one "sung recently" setting, the reports inbox, setup codes).
const fs = require("fs");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const BhajanSubmission = require("../models/BhajanSubmission");
const BhajanReport = require("../models/BhajanReport");
const AdminAuditLog = require("../models/AdminAuditLog");
const DeityRule = require("../models/DeityRule");
const Notification = require("../models/Notification");
const Singer = require("../models/Singer");
const { getThursdaySubmissionStatus, getLocalDateStr } = require("../services/helpers");
const { addDays } = require("../services/sessionTimes");
const appSettings = require("../services/appSettings");

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

async function signedInAdmin(username, password, ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username, password, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  return agent;
}
const superAdmin = () => signedInAdmin(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.43.0.1");
const regularAdmin = () => signedInAdmin("regular_admin", "AdminPass#12345", "10.43.0.2");

// A Thursday weeks ahead: upcoming, and away from the other tests' dates.
function thursdayAhead(weeks) {
  const thu = getThursdaySubmissionStatus();
  return addDays(thu.openThursday || thu.nextThursdayDate, 7 * weeks);
}

async function tokenFrom(agent, url) {
  return csrfOf((await agent.get(url)).text);
}

const entry = (date, fields = {}) =>
  BhajanSubmission.create({ session_date: date, singer_name: "Test Singer", gender: "Male", deity: "Ganesha", title: "S3 Bhajan", speed: "Medium", scale: "5P", ...fields });

test("S3.1: the console asks before leaving an unsaved order and before locking an upcoming session", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "public", "js", "admin-session.js"), "utf8");
  assert.match(src, /addEventListener\("beforeunload"/);
  assert.match(src, /Lock and tell everyone/);
  assert.match(src, /Save or discard the new order first/);

  const admin = await regularAdmin();
  const date = thursdayAhead(3);
  const page = await admin.get(`/admin/date/${date}`);
  const data = JSON.parse(page.text.match(/<script id="consoleData" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.upcoming, true);
});

test("S3.2 + S3.7 + S3.8: the editor picks a deity from the list; a change is recorded and the singer told", async () => {
  const admin = await regularAdmin();
  const date = thursdayAhead(4);
  const row = await entry(date, { deity: "ganesh" });

  const form = await admin.get(`/admin/edit/${row.id}`);
  assert.match(form.text, /<select class="sd-select" id="editDeity" name="deity" required>/);
  assert.match(form.text, /<option value="ganesh" selected>ganesh \(as written\)<\/option>/, "an older entry keeps its own");
  const csrf = csrfOf(form.text);
  const base = { _csrf: csrf, session_date: date, singer_name: "Test Singer", partner_name: "", title: "S3 Bhajan", scale: "5P", speed: "Medium", raga: "" };

  const refused = await admin.post(`/admin/edit/${row.id}`).type("form").send({ ...base, deity: "Nonsense" });
  assert.equal(refused.status, 400);
  assert.match(refused.text, /Choose the deity from the list/);

  const saved = await admin.post(`/admin/edit/${row.id}`).type("form").send({ ...base, deity: "Ganesha", scale: "1.5" });
  assert.equal(saved.status, 302);
  const audit = await AdminAuditLog.findOne({ where: { action: "ENTRY_EDIT", target: `entry ${row.id} (${date})` }, raw: true });
  assert.ok(audit, "recorded");
  assert.match(audit.details, /deity: "ganesh" -> "Ganesha"/);
  assert.match(audit.details, /scale: "5P" -> "1.5"/);
  const told = await Notification.findOne({ where: { type: "entry_changed", target_singer_id: 1 }, order: [["id", "DESC"]], raw: true });
  assert.ok(told, "the singer is told");
  assert.equal(told.link, `/plan-view?session_date=${date}`);
});

test("S3.8: a removed entry is recorded, its singer told, and Undo puts it back with its id", async () => {
  const admin = await regularAdmin();
  const date = thursdayAhead(5);
  const row = await entry(date, { title: "S3 Undo Bhajan" });
  const csrf = await tokenFrom(admin, `/admin/date/${date}`);

  const removed = await admin.post(`/admin/delete/${row.id}`).type("form").send({ _csrf: csrf });
  assert.equal(removed.status, 302);
  assert.equal(await BhajanSubmission.count({ where: { id: row.id } }), 0);
  assert.ok(await AdminAuditLog.findOne({ where: { action: "ENTRY_REMOVE", target: `entry ${row.id} (${date})` } }));
  assert.ok(await Notification.findOne({ where: { type: "entry_removed", target_singer_id: 1 } }), "the singer is told");

  const consolePage = await admin.get(`/admin/date/${date}`);
  assert.match(consolePage.text, /Removed “S3 Undo Bhajan” \(Test Singer\)\./);
  assert.match(consolePage.text, /data-testid="console-undo"/);
  const again = await admin.get(`/admin/date/${date}`);
  assert.doesNotMatch(again.text, /data-testid="console-notice"/, "shown once");

  const undo = await admin.post("/admin/restore-entry").type("form").send({ _csrf: csrfOf(again.text) });
  assert.equal(undo.status, 302);
  const back = await BhajanSubmission.findByPk(row.id, { raw: true });
  assert.ok(back, "put back with its id");
  assert.equal(back.title, "S3 Undo Bhajan");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "ENTRY_RESTORE" } }));

  const twice = await admin.post("/admin/restore-entry").type("form").send({ _csrf: csrfOf(again.text) });
  assert.equal(twice.headers.location, "/admin", "nothing left to undo");
});

test("S3.3: copying a session says what was copied and what was left out", async () => {
  const admin = await regularAdmin();
  const source = "2025-03-06";
  const target = thursdayAhead(6);
  await entry(source, { title: "Copy One" });
  await entry(source, { title: "Copy Two", deity: "Guru" });
  await entry(target, { title: "copy one" });
  const csrf = await tokenFrom(admin, `/admin/date/${target}`);

  await admin.post("/admin/copy-session").type("form").send({ _csrf: csrf, source_date: source, target_date: target });
  let page = await admin.get(`/admin/date/${target}`);
  assert.match(page.text, /1 bhajan copied from 2025-03-06, after the ones already here\. 1 bhajan already here was left out\./);

  await admin.post("/admin/copy-session").type("form").send({ _csrf: csrfOf(page.text), source_date: source, target_date: target });
  page = await admin.get(`/admin/date/${target}`);
  assert.match(page.text, /Nothing was copied: all 2 bhajans of 2025-03-06 are here already\./);

  await admin.post("/admin/copy-session").type("form").send({ _csrf: csrfOf(page.text), source_date: "2025-03-13", target_date: target });
  page = await admin.get(`/admin/date/${target}`);
  assert.match(page.text, /The session of 2025-03-13 has no bhajans: nothing was copied\./);
});

test("S3.4: a singer added or imported under another case of a name is not added twice", async () => {
  const admin = await regularAdmin();
  const csrf = await tokenFrom(admin, "/admin/singers");
  const before = await Singer.count();
  await admin.post("/api/admin/add-singer").set("X-CSRF-Token", csrf).type("form").send({ name: "  test   SINGER ", gender: "Male" });
  assert.equal(await Singer.count(), before, "Test Singer is not added again");

  const csv_text = "name,gender\nTEST SINGER,male\nNew Roster Name,female\nnew roster name,female\n";
  const imported = await admin.post("/api/admin/singers/import-csv").set("X-CSRF-Token", csrf).type("form").send({ csv_text });
  assert.match(imported.headers.location, /csv_imported=1%20added/);
  assert.equal(await Singer.count(), before + 1, "Test Singer not again; the name twice in the file once");
  assert.equal((await Singer.findAll({ where: { name: "New Roster Name" } })).length, 1);
});

test("S3.5: Before you lock reads the date's deity rules", async () => {
  const admin = await regularAdmin();
  const date = thursdayAhead(7);
  await DeityRule.bulkCreate([
    { session_date: date, deity_name: "Sai", min_required: 1, max_allowed: 2 },
    { session_date: date, deity_name: "Shiva", min_required: 0, max_allowed: 1 }
  ]);
  await entry(date, { title: "Rule A", deity: "Ganesha" });
  await entry(date, { title: "Rule B", deity: "Shiva", singer_name: "Unclaimed Singer" });
  await entry(date, { title: "Rule C", deity: "Shiva" });
  const page = await admin.get(`/admin/date/${date}`);
  assert.match(page.text, /<li class="is-warn">.*Sai: 0 of the 1 the rules ask for/);
  assert.match(page.text, /<li class="is-warn">.*Shiva: 2 marked, the rules allow 1/);
  assert.doesNotMatch(page.text, /Sai bhajan/);
});

test("S3.6: one 'sung recently' number, set on the Rules page, read by the console and Mark", async () => {
  const admin = await regularAdmin();
  const twentyDaysAgo = addDays(getLocalDateStr(), -20);
  await entry(twentyDaysAgo, { title: "Recently Sung Check" });
  const ask = () => request(app).get("/api/check-cooldown?title=" + encodeURIComponent("Recently Sung Check"));

  assert.equal(await appSettings.recentlySungDays(), 30);
  assert.equal((await ask()).body.session_date, twentyDaysAgo, "within 30 days");

  const rules = await admin.get("/admin/rules");
  assert.match(rules.text, /<option value="30" selected>30 days<\/option>/);
  await admin.post("/admin/rules/recently-sung").type("form").send({ _csrf: csrfOf(rules.text), days: "14" });
  assert.equal(await appSettings.recentlySungDays(), 14);
  assert.equal((await ask()).body, null, "not within 14 days");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "SETTING_RECENTLY_SUNG" } }));

  const consolePage = await admin.get(`/admin/date/${thursdayAhead(8)}`);
  assert.ok(!consolePage.text.includes("the last two sessions"));

  await admin.post("/admin/rules/recently-sung").type("form").send({ _csrf: csrfOf(rules.text), days: "13" });
  assert.equal(await appSettings.recentlySungDays(), 14, "a number not offered is ignored");
  await appSettings.setRecentlySungDays(30);
});

test("S3.9: the reports inbox comes in pages of 50", async () => {
  const admin = await regularAdmin();
  const rows = Array.from({ length: 55 }, (_, i) => ({
    ticket_code: `S3P-${String(i).padStart(3, "0")}`,
    report_type: "general",
    bhajan_title: `Paged ticket ${i}`,
    categories: JSON.stringify(["suggestion"]),
    description: "A paged ticket"
  }));
  await BhajanReport.bulkCreate(rows);
  const first = await admin.get("/admin/reports?search=Paged%20ticket");
  assert.equal((first.text.match(/id="report-row-/g) || []).length, 50);
  assert.match(first.text, /Page 1 of 2 \(55 tickets\)/);
  assert.match(first.text, /href="\/admin\/reports\?page=2&amp;search=Paged\+ticket"/);
  const second = await admin.get("/admin/reports?search=Paged%20ticket&page=2");
  assert.equal((second.text.match(/id="report-row-/g) || []).length, 5);
});

test("S3.10: super admins make setup codes for every singer with no PIN, shown once to print", async () => {
  const regular = await regularAdmin();
  const csrfRegular = await tokenFrom(regular, "/admin/singers");
  const refused = await regular.post("/admin/singers/setup-codes").type("form").send({ _csrf: csrfRegular });
  assert.notEqual(refused.status, 200);
  assert.doesNotMatch(refused.text || "", /data-role="setup-code"/);

  const admin = await superAdmin();
  const singers = await admin.get("/admin/singers");
  assert.match(singers.text, /data-testid="singers-codes-all"/);
  const res = await admin.post("/admin/singers/setup-codes").type("form").send({ _csrf: csrfOf(singers.text) });
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.match(res.text, /<td>Unclaimed Singer<\/td><td class="sd-num sd-setup-codes__code" data-role="setup-code">[^<]+<\/td>/);
  const withPin = await Singer.findByPk(1, { raw: true });
  assert.ok(!res.text.includes(`<td>${withPin.name}</td>`), "a singer with a PIN gets none");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "SINGER_SETUP_CODES" } }));

  const again = await admin.post("/admin/singers/setup-codes").type("form").send({ _csrf: csrfOf(singers.text) });
  assert.match(again.text, /No new codes/, "valid codes are kept");
  const replaced = await admin.post("/admin/singers/setup-codes").type("form").send({ _csrf: csrfOf(singers.text), replace: "1" });
  assert.match(replaced.text, /<td>Unclaimed Singer<\/td>/);
});
