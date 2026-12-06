// The start-up master sync must never undo admin work (audit P1.9 / M1): an edited bhajan keeps
// its corrections, a bhajan added in the app stays active, and an archived one stays archived,
// both across restarts and when master_bhajans.json itself changes.
const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("stream");
const { URLSearchParams } = require("url");
const { setupTestDb, sequelize } = require("./setup");

const seed = require("../master_bhajans.json");

let app;

function invokeApp(method, url, { headers = {}, body = null, cookies = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = new PassThrough();
    req.url = url;
    req.originalUrl = url;
    req.method = method;
    req.headers = Object.assign({ host: "localhost:8000", accept: "application/json,text/html" }, headers);
    if (cookies.length > 0) req.headers.cookie = cookies.join("; ");
    req.connection = { remoteAddress: "127.0.0.1" };
    req.socket = req.connection;
    const payload = body === null ? null : typeof body === "string" ? body : JSON.stringify(body);
    if (payload !== null) req.headers["content-length"] = String(Buffer.byteLength(payload));
    process.nextTick(() => {
      if (payload !== null) req.push(Buffer.from(payload));
      req.push(null);
    });

    const resHeaders = {};
    const chunks = [];
    const res = new PassThrough();
    res.statusCode = 200;
    res.setHeader = (k, v) => {
      resHeaders[k.toLowerCase()] = v;
    };
    res.getHeader = (k) => resHeaders[k.toLowerCase()];
    res.removeHeader = (k) => {
      delete resHeaders[k.toLowerCase()];
    };
    res.getHeaders = () => resHeaders;
    res.writeHead = (code, h) => {
      res.statusCode = code;
      if (h) Object.assign(resHeaders, h);
    };
    res.write = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      resolve({ status: res.statusCode, headers: resHeaders, text: Buffer.concat(chunks).toString("utf8") });
    };
    app(req, res, (err) => {
      if (err) reject(err);
    });
  });
}

function mergeCookies(existing, setCookieHeader) {
  const map = new Map();
  for (const c of existing) map.set(c.slice(0, c.indexOf("=")), c);
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of list) {
    const pair = String(raw).split(";")[0];
    const idx = pair.indexOf("=");
    if (idx > 0) map.set(pair.slice(0, idx), pair);
  }
  return Array.from(map.values());
}

async function loginAsSuperAdmin() {
  const loginPage = await invokeApp("GET", "/admin-login");
  let cookies = mergeCookies([], loginPage.headers["set-cookie"]);
  const csrf = (loginPage.text.match(/name="csrf-token"\s+content="([^"]+)"/i) || [])[1] || "";
  const loginRes = await invokeApp("POST", "/admin-login", {
    cookies,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      username: process.env.SUPER_ADMIN_USER,
      password: process.env.SUPER_ADMIN_PASS,
      _csrf: csrf
    }).toString()
  });
  cookies = mergeCookies(cookies, loginRes.headers["set-cookie"]);
  assert.ok([200, 302].includes(loginRes.status), `super admin login failed: ${loginRes.status}`);
  const dash = await invokeApp("GET", "/admin", { cookies });
  const postCsrf = (dash.text.match(/name="csrf-token"\s+content="([^"]+)"/i) || [])[1] || csrf;
  return { cookies, csrf: postCsrf };
}

async function postJson(auth, url, body) {
  const res = await invokeApp("POST", url, {
    cookies: auth.cookies,
    headers: { "content-type": "application/json", "x-csrf-token": auth.csrf },
    body
  });
  assert.equal(res.status, 200, `${url} -> ${res.status} ${res.text.slice(0, 200)}`);
  return JSON.parse(res.text);
}

test("master sync keeps admin edits, additions and archives across restarts and catalogue updates", async () => {
  await setupTestDb();
  ({ app } = require("../app"));
  const MasterBhajan = require("../models/MasterBhajan");
  const { syncMasterBhajans } = require("../services/databaseInitializer");

  assert.equal(await MasterBhajan.count({ where: { origin: "seed" } }), seed.length);
  assert.equal(await MasterBhajan.count({ where: { origin: "seed", is_active: true } }), seed.length);

  const [editItem, archiveItem, untouchedItem, deletedItem] = seed;
  const auth = await loginAsSuperAdmin();

  const editTitle = `${editItem.title} (corrected)`;
  await postJson(auth, `/api/admin/update-master-bhajan/${editItem.id}`, {
    title: editTitle,
    deity: "Sai",
    raga: "Corrected raga",
    shruti: "C#",
    lyrics: "Corrected lyrics"
  });
  const added = await postJson(auth, "/api/add-master-bhajan", {
    title: "Bhajan added in the app",
    deity: "Sai",
    tempo: "Slow"
  });
  const addedId = added.bhajan.id;
  await postJson(auth, `/api/admin/delete-master-bhajan/${archiveItem.id}`, {});

  async function assertAdminWorkSurvived(label) {
    const edited = await MasterBhajan.findByPk(editItem.id);
    assert.equal(edited.title, editTitle, `${label}: corrected title`);
    assert.equal(edited.lyrics, "Corrected lyrics", `${label}: corrected lyrics`);
    assert.equal(edited.raga, "Corrected raga", `${label}: corrected raga`);
    assert.equal(edited.admin_modified, true, `${label}: edit is flagged`);
    const addedRow = await MasterBhajan.findByPk(addedId);
    assert.ok(addedRow, `${label}: added bhajan exists`);
    assert.equal(addedRow.is_active, true, `${label}: added bhajan stays active`);
    assert.equal(addedRow.origin, "admin", `${label}: added bhajan is an admin row`);
    const archived = await MasterBhajan.findByPk(archiveItem.id);
    assert.equal(archived.is_active, false, `${label}: archived bhajan stays archived`);
  }

  // 1. A restart with the same catalogue file.
  await syncMasterBhajans();
  await assertAdminWorkSurvived("same file");

  // 2. A seed row missing from the database is put back on the next start, without touching the rest.
  await MasterBhajan.destroy({ where: { id: deletedItem.id } });
  await syncMasterBhajans();
  const restored = await MasterBhajan.findByPk(deletedItem.id);
  assert.ok(restored, "missing seed row is re-inserted");
  assert.equal(restored.origin, "seed");
  assert.equal(restored.is_active, true);
  await assertAdminWorkSurvived("after re-insert");

  // 3. The catalogue file changed (the stored hash no longer matches it). Unedited seed rows take
  //    the file's content, a seed row the file no longer lists is archived, admin work is kept.
  await MasterBhajan.update({ lyrics: "lyrics from an older catalogue" }, { where: { id: untouchedItem.id } });
  await MasterBhajan.create({ id: 990001, title: "Dropped from the catalogue", deity: "Sai", origin: "seed" });
  await sequelize.query("DELETE FROM _app_meta WHERE key = 'master_bhajans_sha256'");
  await syncMasterBhajans();
  await assertAdminWorkSurvived("file changed");
  assert.equal((await MasterBhajan.findByPk(untouchedItem.id)).lyrics, untouchedItem.lyrics || null);
  assert.equal((await MasterBhajan.findByPk(990001)).is_active, false, "dropped seed row is archived");

  // 4. A restored bhajan stays restored too.
  await postJson(auth, `/api/admin/restore-master-bhajan/${archiveItem.id}`, {});
  await sequelize.query("DELETE FROM _app_meta WHERE key = 'master_bhajans_sha256'");
  await syncMasterBhajans();
  assert.equal((await MasterBhajan.findByPk(archiveItem.id)).is_active, true);
});

test("existing databases get the provenance columns once, with earlier corrections detected", async () => {
  await setupTestDb();
  const MasterBhajan = require("../models/MasterBhajan");
  const { ensureMasterBhajanSchema } = require("../services/databaseInitializer");

  // A database from before the provenance columns: one seed row an admin corrected and one row
  // that is not in master_bhajans.json (an older catalogue entry or a super-admin addition).
  const corrected = seed[10];
  const unchanged = seed[11];
  await sequelize.query("UPDATE master_bhajans SET lyrics = 'Corrected before the upgrade' WHERE id = :id", {
    replacements: { id: corrected.id }
  });
  await sequelize.query("ALTER TABLE master_bhajans DROP COLUMN origin");
  await sequelize.query("ALTER TABLE master_bhajans DROP COLUMN admin_modified");
  await sequelize.query(
    "INSERT INTO master_bhajans (id, title, deity, is_active) VALUES (990002, 'Not in the catalogue', 'Sai', 1)"
  );

  await ensureMasterBhajanSchema();

  const row = (id) => MasterBhajan.findByPk(id, { raw: true });
  assert.equal((await row(unchanged.id)).origin, "seed");
  assert.equal(Boolean((await row(unchanged.id)).admin_modified), false);
  assert.equal((await row(corrected.id)).origin, "seed");
  assert.equal(Boolean((await row(corrected.id)).admin_modified), true, "earlier correction is detected");
  assert.equal((await row(990002)).origin, "admin");

  // Running the schema step again changes nothing.
  await MasterBhajan.update({ admin_modified: false }, { where: { id: corrected.id } });
  await ensureMasterBhajanSchema();
  assert.equal(Boolean((await row(corrected.id)).admin_modified), false);
});

// Release review 2026-12-06 (release plan S1.1): production's database was last synced from an older
// master_bhajans.json (develop's adds a recording link), so the stored hash differs when the provenance
// columns arrive. The corrections must still be found, or the first start-up's sync rewrites them.
test("upgrading a database last synced from an older catalogue file keeps its corrections", async () => {
  await setupTestDb();
  const MasterBhajan = require("../models/MasterBhajan");
  const { ensureMasterBhajanSchema, syncMasterBhajans } = require("../services/databaseInitializer");

  const corrected = seed[20];
  const untouched = seed[21];
  const linked = seed.find((item) => item.recording_url);
  await sequelize.query("UPDATE master_bhajans SET lyrics = 'Corrected on the live site', raga = 'Yaman' WHERE id = :id", {
    replacements: { id: corrected.id }
  });
  // Production has no recording links yet: the column arrives with the upgrade, empty.
  await sequelize.query("UPDATE master_bhajans SET recording_url = NULL");
  await sequelize.query("ALTER TABLE master_bhajans DROP COLUMN origin");
  await sequelize.query("ALTER TABLE master_bhajans DROP COLUMN admin_modified");
  await sequelize.query("CREATE TABLE IF NOT EXISTS _app_meta (key VARCHAR(100) PRIMARY KEY, value TEXT)");
  await sequelize.query(
    "INSERT INTO _app_meta (key, value) VALUES ('master_bhajans_sha256', 'hash-of-the-older-catalogue') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );

  await ensureMasterBhajanSchema();
  await syncMasterBhajans();

  const row = (id) => MasterBhajan.findByPk(id, { raw: true });
  const after = await row(corrected.id);
  assert.equal(after.lyrics, "Corrected on the live site", "the correction survives the first sync");
  assert.equal(after.raga, "Yaman");
  assert.equal(Boolean(after.admin_modified), true);
  assert.equal(Boolean((await row(untouched.id)).admin_modified), false, "an untouched bhajan stays a plain seed row");
  assert.equal((await row(untouched.id)).lyrics, untouched.lyrics || null);
  if (linked) {
    // A missing recording link is not a correction: the bhajan stays a plain seed row and gets the file's link.
    const linkedRow = await row(linked.id);
    assert.equal(Boolean(linkedRow.admin_modified), false, "a link the file adds is not taken for a correction");
    assert.equal(linkedRow.recording_url, linked.recording_url);
  }
});
