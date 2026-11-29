// Submissions remember their Master Bank entry (master_id, audit P1.9), so correcting a title in
// the Master Bank does not cut a bhajan off from its past sessions. Older rows are linked once
// at start-up, by the same title or the same letters and digits, and never by a guess.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb, sequelize } = require("./setup");

let app;
let BhajanSubmission;
let MasterBhajan;
let databaseInitializer;
let catalogCache;
let helpers;

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = html.match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

async function loginAsSuperAdmin() {
  const agent = request.agent(app);
  const loginPage = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(loginPage.text)
  });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

async function correctTitle(master, newTitle) {
  await MasterBhajan.update({ title: newTitle, admin_modified: true }, { where: { id: master.id } });
  catalogCache.invalidateMasterCache();
  helpers.invalidateMissingCount();
}

async function columns() {
  const [rows] = await sequelize.query("PRAGMA table_info(bhajans_submitted_v2)");
  return rows.map((c) => c.name);
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
  BhajanSubmission = require("../models/BhajanSubmission");
  MasterBhajan = require("../models/MasterBhajan");
  databaseInitializer = require("../services/databaseInitializer");
  catalogCache = require("../services/catalogCache");
  helpers = require("../services/helpers");
});

test("an existing database gets the master_id column at start-up", async () => {
  await sequelize.query("DROP INDEX IF EXISTS idx_sub_master_id");
  await sequelize.query("ALTER TABLE bhajans_submitted_v2 DROP COLUMN master_id");
  assert.ok(!(await columns()).includes("master_id"));
  await databaseInitializer.ensureSubmissionMasterLink();
  assert.ok((await columns()).includes("master_id"));
  const [indexes] = await sequelize.query("PRAGMA index_list(bhajans_submitted_v2)");
  assert.ok(indexes.some((i) => i.name === "idx_sub_master_id"));
});

test("a bhajan marked through the form keeps its history after the title is corrected", async () => {
  const agent = request.agent(app);
  const loginPage = await agent.get("/singer/login");
  await agent
    .post("/api/singer/login")
    .set("X-CSRF-Token", extractCsrf(loginPage.text))
    .send({ singer_id: 1, pin: "1234", redirect: "/submit-form" });

  const { getThursdaySubmissionStatus } = helpers;
  const status = getThursdaySubmissionStatus();
  const sessionDate = status.openThursday || status.nextThursdayDate;
  const formPage = await agent.get(`/submit-form?session_date=${sessionDate}`);
  const master = await MasterBhajan.findOne({ where: { deity: "Ganesha", is_active: true } });

  const res = await agent.post("/submit-form").type("form").send({
    _csrf: extractCsrf(formPage.text),
    session_date: sessionDate,
    singer_name: "Test Singer",
    gender: "Male",
    deity: "Ganesha",
    title: master.title,
    master_bhajan_id: master.id,
    speed: "Medium",
    scale: "5"
  });
  assert.equal(res.status, 302, res.text.slice(0, 200));
  const saved = await BhajanSubmission.findOne({ where: { session_date: sessionDate, title: master.title } });
  assert.equal(saved.master_id, master.id);

  const oldTitle = master.title;
  await correctTitle(master, `${oldTitle} (Corrected Spelling)`);
  try {
    // The live plan still links the bhajan to its lyrics page...
    const plan = await request(app).get(`/plan-view?session_date=${sessionDate}`);
    assert.equal(plan.status, 200);
    assert.ok(plan.text.includes(`href="/bhajan/${master.id}"`), "plan links the corrected bhajan");
    // ...the cool-down check under the new title finds the earlier booking...
    const cooldown = await request(app).get(
      `/api/check-cooldown?title=${encodeURIComponent(`${oldTitle} (Corrected Spelling)`)}`
    );
    assert.equal(cooldown.status, 200);
    assert.ok(cooldown.body && cooldown.body.id === saved.id, "cool-down sees the old booking");
    // ...and the old title is not reported as missing from the Master Bank.
    const { titles } = await helpers.getMissingBhajanTitles();
    assert.ok(!titles.includes(oldTitle));
  } finally {
    await correctTitle(master, oldTitle);
  }
});

test("earlier submissions are linked once: same title, same letters, and no guessing", async () => {
  const first = await MasterBhajan.create({ title: "Zeta Ambiguous Bhajan", deity: "Sai", origin: "admin" });
  const second = await MasterBhajan.create({ title: "Zeta-Ambiguous-Bhajan", deity: "Sai", origin: "admin" });
  const plain = await MasterBhajan.create({ title: "Omega Linked Bhajan", deity: "Shiva", origin: "admin" });
  const rows = await BhajanSubmission.bulkCreate([
    { session_date: "2025-03-06", singer_name: "A", deity: "Shiva", title: "omega linked bhajan" },
    { session_date: "2025-03-06", singer_name: "A", deity: "Shiva", title: "  Omega   Linked Bhajan " },
    { session_date: "2025-03-06", singer_name: "A", deity: "Shiva", title: "Omega, Linked Bhajan!" },
    { session_date: "2025-03-06", singer_name: "A", deity: "Sai", title: "Zeta Ambiguous Bhajan" },
    { session_date: "2025-03-06", singer_name: "A", deity: "Sai", title: "zeta ambiguous-bhajan!" },
    { session_date: "2025-03-06", singer_name: "A", deity: "Sai", title: "Not In The Catalogue At All" }
  ]);
  await sequelize.query("DELETE FROM _app_meta WHERE key = 'submission_master_id_backfill'");

  await databaseInitializer.backfillSubmissionMasterIds();
  const byId = new Map(
    (await BhajanSubmission.findAll({ where: { id: rows.map((r) => r.id) }, raw: true })).map((r) => [r.id, r])
  );
  const linkOf = (index) => byId.get(rows[index].id).master_id;
  assert.equal(linkOf(0), plain.id, "same title, other case");
  assert.equal(linkOf(1), plain.id, "same title, other spacing");
  assert.equal(linkOf(2), plain.id, "same letters and digits");
  assert.equal(linkOf(3), first.id, "exact title wins over a look-alike");
  assert.equal(linkOf(4), null, "could be either of two catalogue entries: left alone");
  assert.equal(linkOf(5), null);

  // It runs once: rows saved later without a link are not touched by another start-up.
  const later = await BhajanSubmission.create({
    session_date: "2025-03-13",
    singer_name: "A",
    deity: "Shiva",
    title: "Omega Linked Bhajan"
  });
  await databaseInitializer.backfillSubmissionMasterIds();
  assert.equal((await BhajanSubmission.findByPk(later.id)).master_id, null);
  await Promise.all([first.destroy(), second.destroy(), plain.destroy()]);
});

test("an admin's title change re-links the submission; linking a missing title sets it", async () => {
  const auth = await loginAsSuperAdmin();
  const [mata, sai] = await Promise.all([
    MasterBhajan.findOne({ where: { deity: "Mata", is_active: true } }),
    MasterBhajan.findOne({ where: { deity: "Sai", is_active: true } })
  ]);
  const row = await BhajanSubmission.create({
    session_date: "2025-04-03",
    singer_name: "Test Singer",
    deity: "Mata",
    title: mata.title,
    master_id: mata.id,
    speed: "medium"
  });

  const edit = async (title) =>
    auth.agent.post(`/admin/edit/${row.id}`).type("form").send({
      _csrf: auth.csrf,
      session_date: "2025-04-03",
      singer_name: "Test Singer",
      partner_name: "",
      title,
      deity: "Mata",
      scale: "",
      speed: "medium",
      raga: ""
    });
  assert.equal((await edit(sai.title)).status, 302);
  assert.equal((await BhajanSubmission.findByPk(row.id)).master_id, sai.id);
  assert.equal((await edit("A Title The Catalogue Does Not Have")).status, 302);
  assert.equal((await BhajanSubmission.findByPk(row.id)).master_id, null);

  const link = await auth.agent
    .post("/api/admin/reconcile-bhajan")
    .set("X-CSRF-Token", auth.csrf)
    .send({ submitted_title: "A Title The Catalogue Does Not Have", action: "link", master_bhajan_id: mata.id });
  assert.equal(link.status, 200);
  const linked = await BhajanSubmission.findByPk(row.id);
  assert.equal(linked.title, mata.title);
  assert.equal(linked.master_id, mata.id);
});

test("the admin session view links only to bhajans that are in the catalogue now", async () => {
  const auth = await loginAsSuperAdmin();
  const master = await MasterBhajan.findOne({ where: { is_active: true } });
  await BhajanSubmission.create({
    session_date: "2025-05-01",
    singer_name: "Test Singer",
    deity: master.deity,
    title: "A Title Nobody Uses Anywhere Else",
    master_id: master.id,
    speed: "medium"
  });
  const page = async () => (await auth.agent.get("/admin/date/2025-05-01")).text;
  assert.ok((await page()).includes(`href="/bhajan/${master.id}"`), "linked while the entry is in the catalogue");

  await MasterBhajan.update({ is_active: false }, { where: { id: master.id } });
  catalogCache.invalidateMasterCache();
  try {
    assert.ok(!(await page()).includes(`href="/bhajan/${master.id}"`), "no link to an archived bhajan's page (it answers 404)");
  } finally {
    await MasterBhajan.update({ is_active: true }, { where: { id: master.id } });
    catalogCache.invalidateMasterCache();
  }
});
