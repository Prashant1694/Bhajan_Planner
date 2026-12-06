// Release plan S1.2 and S1.3 (2026-12-06): a deployed version's first start-up copies the database
// before any start-up change, once per version; after the start-up changes every column the models
// read must exist, and a gap in a core table stops the start-up instead of serving errors.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupTestDb, sequelize } = require("./setup");

let backupService;
let backupDir;

test.before(async () => {
  await setupTestDb();
  backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-upgrade-backups-"));
  process.env.BACKUP_DIR = backupDir;
  backupService = require("../services/backupService");
});

test.after(() => {
  delete process.env.BACKUP_DIR;
  fs.rmSync(backupDir, { recursive: true, force: true });
});

function upgradeCopies() {
  return backupService.listBackups().filter((backup) => backup.kind === "upgrade");
}

test("the deployed version comes from Railway's commit or APP_VERSION, never from a local run", () => {
  assert.equal(backupService.deployedVersion({ RAILWAY_GIT_COMMIT_SHA: "abc123" }), "abc123");
  assert.equal(backupService.deployedVersion({ APP_VERSION: "v2" }), "v2");
  assert.equal(backupService.deployedVersion({}), "");
});

test("a new version's first start-up copies the database once, before anything else", async () => {
  assert.equal(await backupService.backUpBeforeUpgrade(""), null, "a local run takes no copy");
  assert.equal(upgradeCopies().length, 0);

  const first = await backupService.backUpBeforeUpgrade("commit-one");
  assert.ok(first && fs.existsSync(first), "the first start of a version takes a copy");
  assert.match(path.basename(first), /^before_upgrade_/);
  await backupService.recordStartedVersion("commit-one");
  assert.equal(await backupService.backUpBeforeUpgrade("commit-one"), null, "a restart of the same version takes none");

  // A start-up that failed never recorded its version: the next try copies again (the first copy is kept).
  assert.ok(await backupService.backUpBeforeUpgrade("commit-two"));
  assert.ok(await backupService.backUpBeforeUpgrade("commit-two"));
  assert.equal(upgradeCopies().length, 3);
});

test("only the 5 newest upgrade copies are kept, apart from the daily and safety copies", () => {
  for (const name of fs.readdirSync(backupDir)) fs.rmSync(path.join(backupDir, name), { force: true });
  const stamp = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600e3).toISOString().replace(/[:.]/g, "-");
  for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(backupDir, `before_upgrade_${stamp(i)}.sqlite`), "");
  fs.writeFileSync(path.join(backupDir, `reset_history_${stamp(30)}.sqlite`), "");
  backupService.pruneOldBackups();
  assert.equal(upgradeCopies().length, backupService.UPGRADE_COPIES_KEPT);
  assert.equal(backupService.listBackups().filter((backup) => backup.kind === "safety").length, 1);
});

test("the schema check passes on a complete database", async () => {
  const { verifySchema } = require("../services/databaseInitializer");
  assert.deepEqual(await verifySchema(), []);
});

test("the release rehearsal runs the start-up on a copy and leaves the original untouched", () => {
  const { execFileSync } = require("child_process");
  const dbFile = sequelize.options.storage;
  const before = fs.statSync(dbFile).mtimeMs;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "bp-rehearsal-test-"));
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "rehearse-upgrade.js"), dbFile], {
      env: { ...process.env, REHEARSAL_DIR: work, NODE_TEST_CONTEXT: "" },
      encoding: "utf8",
      timeout: 120000
    });
    assert.match(out, /Start-up finished in/);
    assert.match(out, /Bhajans in the Songbook whose content the start-up changed: 0/);
    assert.match(out, /The copy was deleted/);
    assert.deepEqual(fs.readdirSync(work), [], "nothing is left behind");
    assert.equal(fs.statSync(dbFile).mtimeMs, before, "the original file was not written");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("a missing column in a core table stops the start-up; elsewhere it is reported", async () => {
  const { verifySchema } = require("../services/databaseInitializer");
  await sequelize.query("ALTER TABLE bulletins DROP COLUMN translations");
  const gaps = await verifySchema();
  assert.deepEqual(gaps, [{ table: "bulletins", missing: ["translations"] }]);

  await sequelize.query("ALTER TABLE singer_dictionary DROP COLUMN preferred_language");
  await assert.rejects(verifySchema(), /singer_dictionary: preferred_language/);

  // Put them back for any test that runs after this one in the same database.
  await sequelize.query("ALTER TABLE bulletins ADD COLUMN translations TEXT");
  await sequelize.query("ALTER TABLE singer_dictionary ADD COLUMN preferred_language VARCHAR(5)");
  assert.deepEqual(await verifySchema(), []);
});
