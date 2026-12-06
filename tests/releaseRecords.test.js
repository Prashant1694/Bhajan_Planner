// Release plan S8f + S8g: the coordinators' records. The session history downloads as a spreadsheet (every bhajan,
// one row each, newest session first, each in its lineup's order); every change to a Songbook bhajan goes in the
// audit log with what changed, and the bhajan's page shows the admins its last changes.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const ExcelJS = require("exceljs");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const csrfOf = (html) => {
  const m = String(html).match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || String(html).match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
};
async function signedInAdmin(username, password, ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username, password, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  const home = await agent.get("/admin");
  return { agent, csrf: csrfOf(home.text) };
}
const superAdmin = () => signedInAdmin(process.env.SUPER_ADMIN_USER, process.env.SUPER_ADMIN_PASS, "10.89.0.1");
const regularAdmin = () => signedInAdmin("regular_admin", "AdminPass#12345", "10.89.0.2");

const binary = (res, done) => {
  const chunks = [];
  res.on("data", (c) => chunks.push(c));
  res.on("end", () => done(null, Buffer.concat(chunks)));
};

test("S8f: the session history downloads as a spreadsheet, newest session first, each in its lineup's order", async () => {
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SessionPermission = require("../models/SessionPermission");
  const add = (date, order, fields) =>
    BhajanSubmission.create({ session_date: date, order_index: order, gender: "Female", deity: "Krishna", scale: "5", speed: "Medium", singer_name: "S8f Singer", title: "x", ...fields });
  await add("2024-02-01", 2, { title: "S8f Second", singer_name: "Asha", partner_name: "Meera", raga: "Yaman", deity: "Shiva", gender: "Male", scale: "1" });
  await add("2024-02-01", 1, { title: "S8f First", singer_name: "Ravi", deity: "Ganesha", master_id: 7 });
  await add("2024-02-10", 1, { title: "S8f Festival One", singer_name: "Lata" });
  await SessionPermission.create({ date: "2024-02-10", type: "festival", description: "Shivaratri" });
  await add("2023-12-28", 1, { title: "S8f Out Of Range" });

  const { agent } = await regularAdmin();
  const dash = await agent.get("/admin");
  assert.match(dash.text, /href="\/admin\/sessions\/history\.xlsx"[^>]*data-testid="dash-history-export"/);

  const res = await agent.get("/admin/sessions/history.xlsx?from=2024-01-01&to=2024-12-31").buffer(true).parse(binary);
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /spreadsheetml/);
  assert.match(res.headers["content-disposition"], /attachment; filename=bhajan-history-\d{4}-\d{2}-\d{2}\.xlsx/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(res.body);
  const sheet = book.getWorksheet("Session history");
  const rows = [];
  sheet.eachRow((row) => rows.push(row.values.slice(1)));
  assert.deepEqual(rows[0], ["Date", "Session", "Place", "Deity", "Bhajan", "Singer", "Partner", "Voice", "Pitch", "Western", "Tempo", "Raag", "Songbook no."]);
  const body = rows.slice(1).filter((r) => String(r[4]).startsWith("S8f"));
  assert.deepEqual(
    body.map((r) => [new Date(r[0]).toISOString().slice(0, 10), r[1], r[2], r[4]]),
    [
      ["2024-02-10", "Festival: Shivaratri", 1, "S8f Festival One"],
      ["2024-02-01", "Thursday bhajans", 1, "S8f First"],
      ["2024-02-01", "Thursday bhajans", 2, "S8f Second"]
    ],
    "newest first, in lineup order, the range kept"
  );
  const second = body[2];
  assert.equal(second[5], "Asha");
  assert.equal(second[6], "Meera");
  assert.equal(second[7], "Gents");
  assert.equal(second[8], "1");
  assert.equal(second[9], "C");
  assert.equal(second[11], "Yaman");
  assert.equal(body[1][12], 7, "its Songbook number");

  // Admins only.
  const visitor = await request(app).get("/admin/sessions/history.xlsx");
  assert.equal(visitor.status, 302);
});

test("S8g: each change to a bhajan is recorded with what changed; the bhajan's page shows the admins its last changes", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const AdminAuditLog = require("../models/AdminAuditLog");
  const { describeBhajanChanges } = require("../services/songbookHistory");

  assert.deepEqual(
    describeBhajanChanges({ title: "Om Sai", deity: "Sai", lyrics: "a", shruti: "" }, { title: "Om Sai Ram", deity: "Sai", lyrics: "b", shruti: "5", raga: undefined }),
    ["title: Om Sai → Om Sai Ram", "pitch (gents): none → 5", "words changed"]
  );

  const { agent, csrf } = await superAdmin();
  const added = await agent.post("/api/add-master-bhajan").set("X-CSRF-Token", csrf).send({ title: "S8g Hari Om", deity: "Krishna", raga: "Bhairavi", lyrics: "Hari om" });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const id = added.body.bhajan.id;

  const regular = await regularAdmin();
  const saved = await regular.agent
    .post(`/api/admin/update-master-bhajan/${id}`)
    .set("X-CSRF-Token", regular.csrf)
    .send({ title: "S8g Hari Om Tat Sat", deity: "Krishna", raga: "Bhairavi", lyrics: "Hari om tat sat", shruti: "4", tempo: "Medium" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const link = await regular.agent.post(`/api/admin/master-bhajans/${id}/recording`).set("X-CSRF-Token", regular.csrf).send({ recording_url: "https://www.youtube.com/watch?v=abcdefghijk" });
  assert.equal(link.status, 200);
  // The same link again changes nothing: nothing is recorded.
  await regular.agent.post(`/api/admin/master-bhajans/${id}/recording`).set("X-CSRF-Token", regular.csrf).send({ recording_url: "https://www.youtube.com/watch?v=abcdefghijk" });
  assert.equal((await agent.post(`/api/admin/delete-master-bhajan/${id}`).set("X-CSRF-Token", csrf)).status, 200);
  assert.equal((await agent.post(`/api/admin/restore-master-bhajan/${id}`).set("X-CSRF-Token", csrf)).status, 200);

  const rows = await AdminAuditLog.findAll({ where: { target: `bhajan ${id} (S8g Hari Om Tat Sat)` }, order: [["id", "ASC"]], raw: true });
  const first = await AdminAuditLog.findOne({ where: { action: "SONGBOOK_ADD", target: `bhajan ${id} (S8g Hari Om)` }, raw: true });
  assert.ok(first, "added");
  assert.equal(first.details, "Krishna, raag Bhairavi");
  assert.deepEqual(rows.map((r) => r.action), ["SONGBOOK_EDIT", "SONGBOOK_RECORDING", "SONGBOOK_ARCHIVE", "SONGBOOK_RESTORE"]);
  assert.match(rows[0].details, /^title: S8g Hari Om → S8g Hari Om Tat Sat; tempo: none → Medium; pitch \(gents\): none → 4; words changed/);
  assert.equal(rows[1].details, "recording: none → https://youtu.be/abcdefghijk", "the link in its tidy form, as stored");

  const page = await regular.agent.get(`/bhajan/${id}`);
  assert.match(page.text, /data-testid="bhajan-changes"/);
  const section = (page.text.match(/data-testid="bhajan-changes"[\s\S]*?<\/section>/) || [])[0];
  const titles = [...section.matchAll(/<div class="sd-row__title">([^<]+)<\/div>/g)].map((m) => m[1].replace(/ by .*/, ""));
  assert.deepEqual(titles, ["Restored", "Archived", "Recording", "Corrected", "Added"], "newest first");

  const singerView = await request(app).get(`/bhajan/${id}`);
  assert.doesNotMatch(singerView.text, /data-testid="bhajan-changes"/, "for the admins only");
});
