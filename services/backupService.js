const path = require("path");
const fs = require("fs");
const sequelize = require("../config/database");
const { getLocalDateStr } = require("./helpers");

// A daily backup is taken when the newest one is older than this: at start-up, and checked
// every hour after that. (A fixed 24 h timer never fired on a service redeployed more often
// than once a day.) 20 h also means no calendar day is skipped.
const DAILY_BACKUP_AFTER_MS = 20 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;

// What is kept. Daily copies: the newest of each of the 14 most recent days that have one.
// Downloads: the 2 newest. Safety copies taken before a destructive action (reset, import): the
// 20 newest, whatever their age.
const DAILY_COPIES_KEPT = 14;
const DOWNLOAD_COPIES_KEPT = 2;
const SAFETY_COPIES_KEPT = 20;
const DAILY_PREFIXES = new Set(["daily", "nightly"]); // "nightly" is the old name
const BACKUP_NAME = /^(.+)_(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.sqlite$/;

// Backups live next to the database file. On Railway the database is on the persistent volume
// (DB_PATH=/data/bhajans.db), so the backups are in /data/backups and survive deploys; the app's
// own folder is rebuilt on every deploy. BACKUP_DIR overrides the folder.
function getBackupDir() {
  if (process.env.BACKUP_DIR) return path.resolve(process.env.BACKUP_DIR);
  return path.join(path.dirname(path.resolve(sequelize.options.storage)), "backups");
}

function ensureBackupDir() {
  const dir = getBackupDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function backupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * Creates a consistent snapshot of the database with VACUUM INTO and returns its path.
 * The copy is written under a temporary name and renamed when complete, so an interrupted
 * backup never looks like a finished one.
 */
async function createBackup(prefix = "backup") {
  const dir = ensureBackupDir();
  const safePrefix = String(prefix || "backup").replace(/[^a-z0-9_-]/gi, "_") || "backup";
  const finalPath = path.join(dir, `${safePrefix}_${backupTimestamp()}.sqlite`);
  const partialPath = `${finalPath}.partial`;
  fs.rmSync(partialPath, { force: true });
  try {
    await sequelize.query("VACUUM INTO :target", {
      replacements: { target: partialPath }
    });
    fs.renameSync(partialPath, finalPath);
  } catch (err) {
    fs.rmSync(partialPath, { force: true });
    throw err;
  }
  return finalPath;
}

/** Lists the finished backups in the backup folder, newest first. */
function listBackups() {
  const dir = getBackupDir();
  if (!fs.existsSync(dir)) return [];
  const backups = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".sqlite")) continue;
    const fullPath = path.join(dir, name);
    let stats;
    try {
      stats = fs.statSync(fullPath);
    } catch {
      continue; // removed meanwhile
    }
    if (!stats.isFile()) continue;
    const match = name.match(BACKUP_NAME);
    const prefix = match ? match[1] : "backup";
    // The time in the name is when the backup was taken; copying a file changes its mtime.
    const time = match
      ? Date.parse(`${match[2]}T${match[3]}:${match[4]}:${match[5]}.${match[6]}Z`)
      : stats.mtimeMs;
    const kind = DAILY_PREFIXES.has(prefix) ? "daily" : prefix === "download" ? "download" : "safety";
    backups.push({ name, path: fullPath, prefix, kind, time, size: stats.size });
  }
  return backups.sort((a, b) => b.time - a.time);
}

/** Applies the retention rules above and returns the names of the deleted files. */
function pruneOldBackups() {
  const deleted = [];
  try {
    const backups = listBackups();
    const remove = (backup) => {
      try {
        fs.unlinkSync(backup.path);
        deleted.push(backup.name);
      } catch (err) {
        console.error(`Could not delete old backup ${backup.name}:`, err.message);
      }
    };

    const keptDays = new Set();
    for (const backup of backups.filter((b) => b.kind === "daily")) {
      const day = getLocalDateStr(new Date(backup.time));
      if (keptDays.has(day) || keptDays.size >= DAILY_COPIES_KEPT) {
        remove(backup);
      } else {
        keptDays.add(day);
      }
    }
    backups
      .filter((b) => b.kind === "download")
      .slice(DOWNLOAD_COPIES_KEPT)
      .forEach(remove);
    backups
      .filter((b) => b.kind === "safety")
      .slice(SAFETY_COPIES_KEPT)
      .forEach(remove);

    // Left behind by a backup that was interrupted (for example by a deploy).
    const dir = getBackupDir();
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".sqlite.partial")) continue;
        const fullPath = path.join(dir, name);
        try {
          if (Date.now() - fs.statSync(fullPath).mtimeMs > 24 * 60 * 60 * 1000) {
            fs.unlinkSync(fullPath);
            deleted.push(name);
          }
        } catch {
          // removed meanwhile
        }
      }
    }
  } catch (err) {
    console.error("Failed to prune old backups:", err.message);
  }
  return deleted;
}

function newestDailyBackupTime() {
  const newest = listBackups().find((b) => b.kind === "daily");
  return newest ? newest.time : null;
}

let backupInFlight = null;

/**
 * Takes the daily backup when the newest one is older than maxAgeMs (20 h by default).
 * Returns the new file's path, or null when a recent backup already exists.
 */
function backUpIfDue(maxAgeMs = DAILY_BACKUP_AFTER_MS) {
  if (backupInFlight) return backupInFlight;
  const newest = newestDailyBackupTime();
  if (newest !== null && Date.now() - newest < maxAgeMs) return Promise.resolve(null);
  backupInFlight = (async () => {
    try {
      const file = await createBackup("daily");
      pruneOldBackups();
      console.log(`✅ Database backup saved: ${file}`);
      return file;
    } finally {
      backupInFlight = null;
    }
  })();
  return backupInFlight;
}

/**
 * The download is always a new snapshot taken now, never the newest file on disk (which could
 * be a day old).
 */
// A downloaded copy leaves the server, so it carries no sign-in sessions, no singer PIN hashes (a 4-digit
// PIN is found from its hash in minutes), setup codes or device marks, no visitors' ids, IP addresses or
// browsers, no reporters' contact details, and no push addresses (they prove a device's ownership): audit
// P2.11. Admin passwords stay (bcrypt), so the copy can still be restored; singers then get setup codes for
// new PINs and devices turn notifications on again. The backups kept on the server stay complete.
// Each rule: "delete" the rows, or {column: SQL value} for the columns the table has.
const DOWNLOAD_SCRUB = {
  Sessions: "delete",
  singer_dictionary: {
    pin: "NULL",
    pin_set_at: "NULL",
    setup_code_hash: "NULL",
    setup_code_expires_at: "NULL",
    trusted_device_hash: "NULL"
  },
  activity_logs: { ip_address: "NULL", user_agent: "NULL", session_id: "''" },
  // Who is online right now is not worth keeping in a copy. Its session ids are unique, so blanking them failed
  // the whole download as soon as two visitors were being tracked.
  user_presence: "delete",
  admin_audit_log: { ip_address: "NULL" },
  bhajan_reports: { reporter_contact: "NULL", visitor_id: "NULL" },
  // A push address proves a device's ownership: replaced by an in-app one, unique per row (the column is unique,
  // and one device can have both a push subscription and an in-app one).
  push_subscriptions: {
    endpoint: "CASE WHEN endpoint LIKE 'in_app_%' THEN endpoint ELSE 'in_app_' || device_id || '_' || id END",
    p256dh: "''",
    auth: "''"
  }
};

function sqliteCall(db, method, sql) {
  return new Promise((resolve, reject) => db[method](sql, (err, rows) => (err ? reject(err) : resolve(rows))));
}

async function scrubForDownload(file) {
  const sqlite3 = require("sqlite3");
  const db = await new Promise((resolve, reject) => {
    const handle = new sqlite3.Database(file, sqlite3.OPEN_READWRITE, (err) => (err ? reject(err) : resolve(handle)));
  });
  try {
    for (const [table, rule] of Object.entries(DOWNLOAD_SCRUB)) {
      const columns = (await sqliteCall(db, "all", `PRAGMA table_info("${table}")`)).map((c) => c.name);
      if (columns.length === 0) continue; // a table this database does not have
      if (rule === "delete") {
        await sqliteCall(db, "run", `DELETE FROM "${table}"`);
      } else {
        const set = Object.entries(rule)
          .filter(([column]) => columns.includes(column))
          .map(([column, value]) => `"${column}" = ${value}`);
        if (set.length) await sqliteCall(db, "run", `UPDATE "${table}" SET ${set.join(", ")}`);
      }
    }
    // Deleted rows stay in the file's free pages until it is rebuilt.
    await sqliteCall(db, "run", "VACUUM");
  } finally {
    await new Promise((resolve) => db.close(() => resolve()));
  }
}

// A fresh snapshot for the download, scrubbed as above (the newest file on disk may be hours old).
async function getOrGenerateBackup() {
  const file = await createBackup("download");
  try {
    await scrubForDownload(file);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
  pruneOldBackups();
  return file;
}

let backupTimer = null;

/**
 * Starts the backup schedule: a backup at start-up when the newest is older than 20 h, then an
 * hourly check. Calling it again while it runs does nothing (it used to add another timer).
 * Returns the start-up backup's promise, or null.
 */
function startNightlyBackupScheduler() {
  if (process.env.NODE_ENV === "test") return null;
  if (backupTimer) return null;
  backupTimer = setInterval(() => {
    backUpIfDue().catch((err) => console.error("Daily database backup failed:", err.message));
  }, CHECK_EVERY_MS);
  if (backupTimer && typeof backupTimer.unref === "function") backupTimer.unref();
  return backUpIfDue().catch((err) => {
    console.error("Start-up database backup failed:", err.message);
    return null;
  });
}

function stopBackupScheduler() {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
}

function isBackupSchedulerRunning() {
  return Boolean(backupTimer);
}

module.exports = {
  createBackup,
  listBackups,
  pruneOldBackups,
  backUpIfDue,
  getOrGenerateBackup,
  getBackupDir,
  startNightlyBackupScheduler,
  startBackupScheduler: startNightlyBackupScheduler,
  stopBackupScheduler,
  isBackupSchedulerRunning,
  DAILY_BACKUP_AFTER_MS,
  DAILY_COPIES_KEPT,
  DOWNLOAD_COPIES_KEPT,
  SAFETY_COPIES_KEPT
};
