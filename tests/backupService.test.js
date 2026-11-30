// Backups must survive deploys and be current (audit P1.11): they are written next to the
// database (on Railway, the /data volume), taken at start-up when the newest is older than 20 h,
// kept for 14 days, and the download is a snapshot taken at that moment.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const request = require("supertest");
const sqlite3 = require("sqlite3");
const { setupTestDb, sequelize } = require("./setup");

let app;
let backupService;
let BhajanSubmission;
let backupDir;

function stamp(msAgo) {
  return new Date(Date.now() - msAgo).toISOString().replace(/[:.]/g, "-");
}

function touch(name) {
  fs.writeFileSync(path.join(backupDir, name), "");
}

function emptyBackupDir() {
  for (const name of fs.readdirSync(backupDir)) fs.rmSync(path.join(backupDir, name), { force: true });
}

function queryFile(file, sql) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) return reject(openErr);
      db.all(sql, (err, rows) => db.close(() => (err ? reject(err) : resolve(rows))));
    });
  });
}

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
  return agent;
}

function binary(res, callback) {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

test.before(async () => {
  await setupTestDb();
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-backups-"));
  process.env.BACKUP_DIR = backupDir;
  ({ app } = require("../app"));
  backupService = require("../services/backupService");
  BhajanSubmission = require("../models/BhajanSubmission");
});

test.after(() => {
  delete process.env.BACKUP_DIR;
  fs.rmSync(backupDir, { recursive: true, force: true });
});

test("backups are written next to the database, not into the app folder", () => {
  delete process.env.BACKUP_DIR;
  try {
    const dir = backupService.getBackupDir();
    assert.equal(dir, path.join(path.dirname(path.resolve(sequelize.options.storage)), "backups"));
    assert.notEqual(dir, path.join(__dirname, "..", "backups"));
  } finally {
    process.env.BACKUP_DIR = backupDir;
  }
});

test("a backup is a complete, readable copy, and no half-written file is left", async () => {
  emptyBackupDir();
  await BhajanSubmission.create({
    session_date: "2026-01-08",
    singer_name: "Backup Probe Singer",
    title: "Backup Probe Bhajan",
    deity: "Sai"
  });
  const file = await backupService.createBackup("before_test");
  assert.equal(path.dirname(file), backupDir);
  assert.deepEqual(
    fs.readdirSync(backupDir).filter((name) => name.endsWith(".partial")),
    []
  );
  const rows = await queryFile(file, "SELECT title FROM bhajans_submitted_v2 WHERE title = 'Backup Probe Bhajan'");
  assert.equal(rows.length, 1);
  const check = await queryFile(file, "PRAGMA integrity_check");
  assert.equal(check[0].integrity_check, "ok");
});

test("a backup is taken when the newest daily one is older than 20 hours, and only then", async () => {
  emptyBackupDir();
  assert.ok(await backupService.backUpIfDue(), "no backup yet: take one");
  assert.equal(await backupService.backUpIfDue(), null, "fresh backup: nothing to do");

  emptyBackupDir();
  touch(`daily_${stamp(21 * 60 * 60 * 1000)}.sqlite`);
  touch(`download_${stamp(60 * 1000)}.sqlite`); // a download does not count as the daily backup
  const created = await backupService.backUpIfDue();
  assert.ok(created && /daily_/.test(path.basename(created)));

  emptyBackupDir();
  touch(`daily_${stamp(19 * 60 * 60 * 1000)}.sqlite`);
  assert.equal(await backupService.backUpIfDue(), null);
});

test("the start-up schedule takes the boot backup once and never adds a second timer", async () => {
  emptyBackupDir();
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  let first;
  let second;
  try {
    first = backupService.startNightlyBackupScheduler();
    second = backupService.startNightlyBackupScheduler();
  } finally {
    process.env.NODE_ENV = previousEnv;
  }
  try {
    assert.ok(first, "the first call starts the schedule");
    assert.equal(second, null, "a second call does nothing");
    assert.ok(await first, "and takes the start-up backup");
    assert.equal(backupService.isBackupSchedulerRunning(), true);
    assert.equal(
      fs.readdirSync(backupDir).filter((name) => name.startsWith("daily_")).length,
      1
    );
  } finally {
    backupService.stopBackupScheduler();
  }
});

test("the session scheduler also starts only once", () => {
  const scheduler = require("../services/sessionScheduler");
  const realSetInterval = global.setInterval;
  const previousEnv = process.env.NODE_ENV;
  let timers = 0;
  global.setInterval = () => {
    timers++;
    return { unref() {} };
  };
  process.env.NODE_ENV = "development";
  try {
    scheduler.startSessionScheduler();
    scheduler.startSessionScheduler();
  } finally {
    process.env.NODE_ENV = previousEnv;
    global.setInterval = realSetInterval;
  }
  try {
    assert.equal(timers, 1);
    assert.equal(scheduler.isSessionSchedulerRunning(), true);
  } finally {
    scheduler.stopSessionScheduler();
  }
});

test("retention keeps 14 daily copies, the 2 newest downloads and 20 safety copies", () => {
  emptyBackupDir();
  const DAY = 24 * 60 * 60 * 1000;
  for (let day = 1; day <= 20; day++) touch(`daily_${stamp(day * DAY)}.sqlite`);
  touch(`daily_${stamp(2 * DAY + 1000)}.sqlite`); // a second, older copy of the same day
  touch(`nightly_${stamp(25 * DAY)}.sqlite`); // old name, same rules
  for (let i = 1; i <= 3; i++) touch(`download_${stamp(i * 60 * 1000)}.sqlite`);
  for (let i = 1; i <= 22; i++) touch(`before_import_${stamp(i * 90 * DAY)}.sqlite`);
  // (The name is built once: two stamp() calls can fall in different milliseconds.)
  const partial = `daily_${stamp(3 * DAY)}.sqlite.partial`;
  touch(partial);
  fs.utimesSync(path.join(backupDir, partial), new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));

  backupService.pruneOldBackups();

  const kept = backupService.listBackups();
  const daily = kept.filter((b) => b.kind === "daily");
  const { getLocalDateStr } = require("../services/helpers");
  const days = new Set(daily.map((b) => getLocalDateStr(new Date(b.time))));
  assert.equal(daily.length, 14);
  assert.equal(days.size, 14, "one copy per day");
  assert.ok(daily.every((b) => Date.now() - b.time < 15 * DAY), "the newest 14 days");
  assert.equal(kept.filter((b) => b.kind === "download").length, 2);
  const safety = kept.filter((b) => b.kind === "safety");
  assert.equal(safety.length, 20, "safety copies are kept by count, not by age");
  assert.deepEqual(fs.readdirSync(backupDir).filter((name) => name.endsWith(".partial")), []);
});

test("the download is a snapshot taken now, not the newest file on disk", async () => {
  emptyBackupDir();
  await backupService.createBackup("daily"); // an earlier backup, without the row below
  await BhajanSubmission.create({
    session_date: "2026-01-15",
    singer_name: "Download Probe Singer",
    title: "Download Probe Bhajan",
    deity: "Sai"
  });

  const agent = await loginAsSuperAdmin();
  // P2.11: the link opens a page that asks for the password again; only the POST sends the file.
  const page = await agent.get("/admin/download-backup");
  assert.equal(page.status, 200);
  assert.match(page.text, /name="admin_password"/);
  assert.ok(!String(page.headers["content-disposition"] || "").includes("attachment"));
  const csrf = extractCsrf(page.text);
  const download = (password) =>
    agent.post("/admin/download-backup").type("form").send({ _csrf: csrf, admin_password: password }).buffer(true).parse(binary);
  for (const wrong of ["", "not-the-password"]) {
    const refused = await download(wrong);
    assert.equal(refused.status, 403, `password ${JSON.stringify(wrong)}`);
    assert.ok(!String(refused.headers["content-disposition"] || "").includes("attachment"));
  }
  const res = await download(process.env.SUPER_ADMIN_PASS);
  assert.equal(res.status, 200);
  assert.match(String(res.headers["content-disposition"]), /download_.*\.sqlite/);
  const downloaded = path.join(backupDir, "downloaded-copy.sqlite.check");
  fs.writeFileSync(downloaded, res.body);
  const rows = await queryFile(
    downloaded,
    "SELECT title FROM bhajans_submitted_v2 WHERE title = 'Download Probe Bhajan'"
  );
  assert.equal(rows.length, 1);
});

test("P2.11: a downloaded copy carries no sign-in sessions, singer PINs, setup codes or visitor addresses", async () => {
  emptyBackupDir();
  const Singer = require("../models/Singer");
  const ActivityLog = require("../models/ActivityLog");
  await Singer.update({ setup_code_hash: "x".repeat(64), trusted_device_hash: "y".repeat(64) }, { where: { id: 1 } });
  await ActivityLog.create({ session_id: "sess_probe", username: "Guest", action: "VIEW_PAGE", page_url: "/", ip_address: "203.0.113.9", user_agent: "ProbeBrowser/1.0" });
  const PushSubscription = require("../models/PushSubscription");
  const BhajanReport = require("../models/BhajanReport");
  await PushSubscription.create({ singer_id: 1, device_id: "dev_backup_probe_1", endpoint: "https://fcm.googleapis.com/fcm/send/probe-endpoint-secret", p256dh: "B".repeat(87), auth: "A".repeat(22), enabled: true });
  // The same device also has an in-app subscription, and two visitors are being tracked: the copy used to fail
  // on both (unique columns blanked or rewritten to the same value; audit Phase 5 finding).
  await PushSubscription.create({ singer_id: 1, device_id: "dev_backup_probe_1", endpoint: "in_app_dev_backup_probe_1", enabled: true });
  const UserPresence = require("../models/UserPresence");
  for (const sid of ["sess_presence_a", "sess_presence_b"]) {
    await UserPresence.upsert({ session_id: sid, user_type: "guest", username: "Guest", ip_address: "203.0.113.7", user_agent: "ProbeBrowser/1.0", last_seen_at: new Date() });
  }
  await BhajanReport.create({ ticket_code: "REP-BACKUP01", report_type: "general", bhajan_title: "x", categories: "[]", description: "x", reporter_name: "R", reporter_contact: "98765 99999", visitor_id: "dev_backup_visitor_1", status: "open" });
  const agent = await loginAsSuperAdmin(); // its session is in the Sessions table now
  const [[{ live }]] = await sequelize.query("SELECT COUNT(*) AS live FROM Sessions");
  assert.ok(live > 0);
  const page = await agent.get("/admin/download-backup");
  const res = await agent
    .post("/admin/download-backup")
    .type("form")
    .send({ _csrf: extractCsrf(page.text), admin_password: process.env.SUPER_ADMIN_PASS })
    .buffer(true)
    .parse(binary);
  assert.equal(res.status, 200);
  const file = path.join(backupDir, "scrubbed-copy.sqlite.check");
  fs.writeFileSync(file, res.body);
  assert.equal((await queryFile(file, "SELECT COUNT(*) AS n FROM Sessions"))[0].n, 0, "no sign-in sessions");
  const secrets = await queryFile(file, "SELECT COUNT(*) AS n FROM singer_dictionary WHERE pin IS NOT NULL OR setup_code_hash IS NOT NULL OR trusted_device_hash IS NOT NULL");
  assert.equal(secrets[0].n, 0, "no PIN hashes, setup codes or device marks");
  assert.ok((await queryFile(file, "SELECT COUNT(*) AS n FROM singer_dictionary"))[0].n > 0, "the singers themselves are there");
  const visits = await queryFile(file, "SELECT COUNT(*) AS n FROM activity_logs WHERE ip_address IS NOT NULL OR user_agent IS NOT NULL OR session_id <> ''");
  assert.equal(visits[0].n, 0, "no visitor ids, addresses or browsers");
  const pushes = await queryFile(file, "SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint NOT LIKE 'in_app_%' OR p256dh <> '' OR auth <> ''");
  assert.equal(pushes[0].n, 0, "no push addresses (they prove a device's ownership)");
  assert.equal((await queryFile(file, "SELECT COUNT(*) AS n FROM user_presence"))[0].n, 0, "no record of who was online");
  const contacts = await queryFile(file, "SELECT COUNT(*) AS n FROM bhajan_reports WHERE reporter_contact IS NOT NULL OR visitor_id IS NOT NULL");
  assert.equal(contacts[0].n, 0, "no reporters' contact details or device ids");
  assert.ok(!res.body.includes(Buffer.from("probe-endpoint-secret")) && !res.body.includes(Buffer.from("98765 99999")));
  const admins = await queryFile(file, "SELECT COUNT(*) AS n FROM admin_users WHERE password_hash LIKE '$2%'");
  assert.ok(admins[0].n > 0, "admin passwords stay, so the copy can be restored");
  assert.ok(!res.body.includes(Buffer.from("203.0.113.9")) && !res.body.includes(Buffer.from("ProbeBrowser")));
  // Deleted rows linger in a file's free pages until it is rebuilt: the sessions' data is not there either.
  assert.ok(!res.body.includes(Buffer.from('"adminLastActive"')), "not even in free pages");
  // The live database is untouched.
  assert.ok((await Singer.scope("withSecrets").findByPk(1)).pin);
});

test("the backup taken before Reset History goes to the same folder", async () => {
  emptyBackupDir();
  const before = await BhajanSubmission.count();
  assert.ok(before > 0);
  const agent = await loginAsSuperAdmin();
  const page = await agent.get("/admin/danger-reset-history");
  const res = await agent.post("/admin/danger-reset-history").type("form").send({
    _csrf: extractCsrf(page.text),
    confirmation: "DELETE ALL HISTORY",
    admin_password: process.env.SUPER_ADMIN_PASS
  });
  assert.equal(res.status, 200);
  assert.equal(await BhajanSubmission.count(), 0);

  const safety = backupService.listBackups().filter((b) => b.prefix === "before_danger_reset");
  assert.equal(safety.length, 1);
  const rows = await queryFile(safety[0].path, "SELECT COUNT(*) AS c FROM bhajans_submitted_v2");
  assert.equal(rows[0].c, before, "the deleted history is in the backup");
});
