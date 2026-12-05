// The admin Languages page (multilingual module L6): an admin corrects a phrase, every page shows it at once (and
// the browser's phrases script gets a new version); a correction must keep the phrase's {values} and links; "back to
// the shipped text" undoes it; the list goes out as an Excel file and comes back corrected (shown first, then
// applied); every change is in the audit log; singers and visitors cannot reach any of it; start-up loads the
// corrections from the database.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const ExcelJS = require("exceljs");

process.env.BP_TEST_SHELL = "1";
const { setupTestDb } = require("./setup");
const i18n = require("../services/i18n");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const meta = String(html).match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = String(html).match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

async function admin(ip) {
  const agent = request.agent(app).set("X-Forwarded-For", ip);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: "regular_admin", password: "AdminPass#12345", _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: csrfOf(dash.text) };
}

const KEY = "hub.pin.title"; // "Change your PIN"

test("L6: an admin's correction shows at once, on the pages and in the browser's phrases; back to the shipped text undoes it", async () => {
  const { agent, csrf } = await admin("10.81.1.1");
  const page = await agent.get("/admin/languages");
  assert.equal(page.status, 200);
  assert.match(page.text, /data-testid="admin-languages"/);
  assert.match(page.text, /href="\/admin\/languages"/, "the admin menu links it");

  const list = await agent.get("/api/admin/languages").set("Accept", "application/json");
  assert.equal(list.status, 200);
  const row = list.body.rows.find((r) => r.key === KEY);
  assert.ok(row, "the phrase is listed");
  assert.equal(row.text.hi, i18n.shippedText("hi", KEY));
  assert.equal(row.group, "My Hub");
  assert.ok(row.used.includes("views/singer-hub.ejs"), row.used.join(", "));
  assert.ok(list.body.rows.some((r) => r.key === "term.raag.yaman" && r.group === "Raag names"), "raag names are in the list");

  const scriptBefore = i18n.clientScript("hi").url;
  const save = await agent.post("/api/admin/languages/save").set("X-CSRF-Token", csrf).send({ key: KEY, locale: "hi", text: "अपना पिन बदलें (सुधारा)" });
  assert.equal(save.status, 200, JSON.stringify(save.body));
  assert.equal(save.body.corrected, true);
  assert.equal(i18n.t("hi", KEY), "अपना पिन बदलें (सुधारा)");
  // A page script's phrase changes the script's version.
  const jsKey = "js.hub.away";
  await agent.post("/api/admin/languages/save").set("X-CSRF-Token", csrf).send({ key: jsKey, locale: "hi", text: "नहीं आऊँगा (सुधारा)" });
  assert.notEqual(i18n.clientScript("hi").url, scriptBefore, "the phrases script has a new version");
  const served = await request(app).get(i18n.clientScript("hi").url);
  assert.ok(served.text.includes("नहीं आऊँगा (सुधारा)"));

  const UiTranslation = require("../models/UiTranslation");
  assert.equal(await UiTranslation.count({ where: { key: KEY, locale: "hi" } }), 1);
  const AdminAuditLog = require("../models/AdminAuditLog");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "LANGUAGE_EDIT", target: `Hindi · ${KEY}` } }), "in the audit log");

  // Start-up reads the corrections from the database.
  i18n.setOverrides({});
  assert.equal(i18n.t("hi", KEY), i18n.shippedText("hi", KEY));
  await require("../services/uiTranslations").loadIntoMemory();
  assert.equal(i18n.t("hi", KEY), "अपना पिन बदलें (सुधारा)");

  for (const key of [KEY, jsKey]) {
    const reset = await agent.post("/api/admin/languages/reset").set("X-CSRF-Token", csrf).send({ key, locale: "hi" });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.text, i18n.shippedText("hi", key));
  }
  assert.equal(await UiTranslation.count({ where: { key: KEY } }), 0);
  assert.equal(i18n.clientScript("hi").url, scriptBefore, "back to the same version");

  // Saving the shipped text itself leaves no correction behind.
  await agent.post("/api/admin/languages/save").set("X-CSRF-Token", csrf).send({ key: KEY, locale: "gu", text: i18n.shippedText("gu", KEY) });
  assert.equal(await UiTranslation.count({ where: { key: KEY } }), 0);
});

test("L6: a correction keeps the phrase's {values} and links, and is not empty", async () => {
  const { agent, csrf } = await admin("10.81.1.2");
  const post = (key, locale, text) => agent.post("/api/admin/languages/save").set("X-CSRF-Token", csrf).send({ key, locale, text });
  const lost = await post("hub.history.play", "hi", "रिकॉर्डिंग चलाएँ");
  assert.equal(lost.status, 400);
  assert.match(lost.body.error, /Keep \{time\}/);
  const extra = await post("hub.history.play", "gu", "{time} {name}થી વગાડો");
  assert.equal(extra.status, 400);
  assert.match(extra.body.error, /\{name\} is not a value this phrase has/);
  const link = await post("js.rem.noPin", "gu", "આ નામનો પિન નથી. [સાઇન-ઇન પેજ](login) પર બનાવો.");
  assert.equal(link.status, 400);
  assert.match(link.body.error, /Keep the link as \[words\]\(signin\)/);
  assert.equal((await post(KEY, "hi", "   ")).status, 400);
  assert.equal((await post("no.such.key", "hi", "x")).status, 400);
  assert.equal((await post(KEY, "fr", "x")).status, 400);
  assert.equal(i18n.t("hi", "hub.history.play", { time: "1:00" }), i18n.shippedText("hi", "hub.history.play").replace("{time}", "1:00"), "nothing saved");
});

test("L6: the Excel file goes out with every phrase and comes back: what changes is shown, then applied", async () => {
  const { agent, csrf } = await admin("10.81.1.3");
  const file = await agent.get("/admin/languages/download").buffer(true).parse((res, done) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => done(null, Buffer.concat(chunks)));
  });
  assert.equal(file.status, 200);
  assert.match(file.headers["content-type"], /spreadsheetml/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(file.body);
  const sheet = book.worksheets[0];
  assert.deepEqual(sheet.getRow(1).values.slice(1), ["Key", "Page", "English", "Hindi", "Gujarati"]);
  assert.equal(sheet.rowCount - 1, i18n.keys().length, "one row per phrase");

  // Correct two phrases (one wrongly) and name a key the app does not have.
  sheet.eachRow((row, n) => {
    if (n === 1) return;
    const key = row.getCell(1).value;
    if (key === KEY) row.getCell(5).value = "આપનો પિન બદલો (ફાઇલથી)";
    if (key === "hub.history.play") row.getCell(4).value = "रिकॉर्डिंग चलाएँ";
  });
  sheet.addRow(["no.such.key", "", "x", "y", "z"]);
  const upload = await agent
    .post("/api/admin/languages/upload")
    .set("X-CSRF-Token", csrf)
    .attach("file", Buffer.from(await book.xlsx.writeBuffer()), "phrases.xlsx");
  assert.equal(upload.status, 200, JSON.stringify(upload.body));
  assert.equal(upload.body.changes.length, 2);
  const good = upload.body.changes.find((c) => c.key === KEY);
  assert.equal(good.locale, "gu");
  assert.equal(good.problem, "");
  assert.match(upload.body.changes.find((c) => c.key === "hub.history.play").problem, /Keep \{time\}/);
  assert.equal(upload.body.unknownCount, 1);
  assert.equal(i18n.t("gu", KEY), i18n.shippedText("gu", KEY), "nothing changes before Apply");

  const apply = await agent.post("/api/admin/languages/apply").set("X-CSRF-Token", csrf).send({ changes: [{ key: KEY, locale: "gu", text: good.to }] });
  assert.equal(apply.status, 200);
  assert.equal(apply.body.saved, 1);
  assert.equal(i18n.t("gu", KEY), "આપનો પિન બદલો (ફાઇલથી)");
  const AdminAuditLog = require("../models/AdminAuditLog");
  assert.ok(await AdminAuditLog.findOne({ where: { action: "LANGUAGE_UPLOAD" } }));
  await agent.post("/api/admin/languages/reset").set("X-CSRF-Token", csrf).send({ key: KEY, locale: "gu" });

  const notExcel = await agent.post("/api/admin/languages/upload").set("X-CSRF-Token", csrf).attach("file", Buffer.from("not a spreadsheet"), "x.xlsx");
  assert.equal(notExcel.status, 400);
});

test("L6: singers and visitors cannot reach the Languages page or change a phrase", async () => {
  const visitor = await request(app).get("/admin/languages");
  assert.ok([302, 303].includes(visitor.status), String(visitor.status));
  const api = await request(app).get("/api/admin/languages").set("Accept", "application/json");
  assert.ok([401, 403].includes(api.status), String(api.status));

  const singer = request.agent(app).set("X-Forwarded-For", "10.81.1.4");
  const login = await singer.get("/singer/login");
  await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(login.text)).send({ singer_id: 1, pin: "1234" });
  const save = await singer.post("/api/admin/languages/save").set("X-CSRF-Token", csrfOf(login.text)).send({ key: KEY, locale: "hi", text: "x" });
  assert.ok([401, 403].includes(save.status), String(save.status));
  assert.equal(i18n.t("hi", KEY), i18n.shippedText("hi", KEY));
});
