#!/usr/bin/env node
// Release rehearsal (release plan S1/S9, 2026-12-06): runs this code's start-up on a COPY of a database
// (for example production's, from Admin > Download backup on the live site) and reports what the
// start-up changed, before the same code starts on the real one.
//
//   node scripts/rehearse-upgrade.js <database file> [--keep]
//
// The file itself is never opened for writing: it is copied into a new temporary folder first, and the
// copy is deleted at the end (it holds personal data) unless --keep is given. Nothing is sent anywhere:
// no .env is read, pushes, R2 and Google are not configured, and the schedulers do not start (the
// start-up runs as under test, which also keeps the database on the copy).
//
// What it reports: how long the start-up took; rows per table before and after; columns added; the
// catalogue bhajans whose content changed (anything listed there that an admin had corrected is a
// problem); corrections kept; singers without a PIN; admin accounts whose singer link was removed;
// and the copy the new version would take before it starts.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const args = process.argv.slice(2);
const source = args.find((arg) => !arg.startsWith("--"));
const keep = args.includes("--keep");
if (!source || !fs.existsSync(source)) {
  console.error("Usage: node scripts/rehearse-upgrade.js <database file> [--keep]");
  process.exit(2);
}

const workDir = fs.mkdtempSync(path.join(process.env.REHEARSAL_DIR || os.tmpdir(), "bp-rehearsal-"));
const copy = path.join(workDir, "rehearsal.db");
fs.copyFileSync(source, copy);
for (const suffix of ["-wal", "-shm"]) {
  if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, copy + suffix);
}

// Before anything loads the database layer: the copy, a test start-up, nothing configured.
process.env.NODE_ENV = "test";
process.env.DB_PATH = copy;
process.env.BACKUP_DIR = path.join(workDir, "backups");
for (const name of Object.keys(process.env)) {
  if (/^(VAPID_|CLOUDFLARE_R2_|GOOGLE_|R2_)/.test(name)) delete process.env[name];
}

const sqlite3 = require("sqlite3");
const SEED = require("../master_bhajans.json");
const COMPARED = ["title", "deity", "level", "tempo", "raga", "raga_notes", "shruti", "shruti_female", "language", "lyrics", "sheet_filename"];

function all(db, sql) {
  return new Promise((resolve, reject) => db.all(sql, (err, rows) => (err ? reject(err) : resolve(rows))));
}

async function snapshot() {
  const db = await new Promise((resolve, reject) => {
    const handle = new sqlite3.Database(copy, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(handle)));
  });
  try {
    const tables = (await all(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map((row) => row.name);
    const counts = {};
    const columns = {};
    for (const table of tables) {
      const quoted = `"${table.replace(/"/g, '""')}"`;
      counts[table] = (await all(db, `SELECT COUNT(*) AS n FROM ${quoted}`))[0].n;
      columns[table] = (await all(db, `PRAGMA table_info(${quoted})`)).map((col) => col.name);
    }
    const bank = {};
    if (tables.includes("master_bhajans")) {
      const present = new Set(columns.master_bhajans);
      const fields = COMPARED.filter((field) => present.has(field));
      for (const row of await all(db, `SELECT id, ${fields.join(", ")} FROM master_bhajans`)) {
        const values = {};
        for (const field of fields) {
          values[field] = crypto.createHash("sha1").update(row[field] == null ? "" : String(row[field])).digest("hex");
        }
        bank[row.id] = values;
      }
    }
    const scalar = async (sql) => {
      try {
        return (await all(db, sql))[0];
      } catch (err) {
        return { error: err.message };
      }
    };
    return {
      tables,
      counts,
      columns,
      bank,
      singersWithoutPin: await scalar("SELECT COUNT(*) AS n FROM singer_dictionary WHERE pin IS NULL OR pin = ''"),
      adminLinks: tables.includes("admin_users") && columns.admin_users.includes("singer_id")
        ? await all(db, "SELECT id, username, singer_id FROM admin_users WHERE singer_id IS NOT NULL")
        : [],
      corrected: columns.master_bhajans && columns.master_bhajans.includes("admin_modified")
        ? (await scalar("SELECT COUNT(*) AS n FROM master_bhajans WHERE admin_modified = 1")).n
        : null
    };
  } finally {
    await new Promise((resolve) => db.close(resolve));
  }
}

function captureLog() {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of Object.keys(original)) {
    console[level] = (...parts) => lines.push(`${level === "log" ? "" : `[${level}] `}${parts.map(String).join(" ")}`);
  }
  return {
    lines,
    restore() {
      Object.assign(console, original);
    }
  };
}

(async () => {
  console.log(`Rehearsal on a copy of ${path.resolve(source)}`);
  console.log(`Copy: ${copy}\n`);
  const before = await snapshot();

  const log = captureLog();
  const started = Date.now();
  let failure = null;
  let upgradeCopy = null;
  try {
    const backupService = require("../services/backupService");
    upgradeCopy = await backupService.backUpBeforeUpgrade("rehearsal");
    await require("../services/databaseInitializer").initializeDatabase();
  } catch (err) {
    failure = err;
  } finally {
    log.restore();
    try {
      await require("../config/database").close();
    } catch {
      // already closed
    }
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const after = await snapshot();

  console.log(failure ? `START-UP FAILED after ${seconds} s: ${failure.message}` : `Start-up finished in ${seconds} s (the health check waits up to 120 s).`);
  console.log(upgradeCopy ? `The copy taken before the upgrade: ${path.basename(upgradeCopy)} (${(fs.statSync(upgradeCopy).size / 1e6).toFixed(1)} MB)` : "No copy before the upgrade was taken.");

  console.log("\nStart-up log (the lines that say what it did):");
  for (const line of log.lines) {
    if (/Master Bhajan|bhajans|correct|refresh|unlink|link|missing|fail|error|warn|migrat|backfill|column|Devanagari/i.test(line)) {
      console.log(`  ${line.slice(0, 300)}`);
    }
  }

  console.log("\nTables (rows before -> after):");
  for (const table of [...new Set([...before.tables, ...after.tables])].sort()) {
    const was = before.counts[table];
    const now = after.counts[table];
    const added = (after.columns[table] || []).filter((col) => !(before.columns[table] || []).includes(col));
    const mark = was === undefined ? "  (new table)" : was !== now ? "  (changed)" : "";
    console.log(`  ${table}: ${was ?? "-"} -> ${now ?? "-"}${mark}${added.length && was !== undefined ? `; new columns: ${added.join(", ")}` : ""}`);
  }

  // Only the fields the database had before the start-up are compared (a column it adds is not a change).
  const seedIds = new Set(SEED.map((item) => String(item.id)));
  const list = (ids) => `${ids.slice(0, 30).join(", ")}${ids.length > 30 ? `, ... (${ids.length})` : ""}`;
  const byField = {};
  const changed = new Set();
  for (const [id, was] of Object.entries(before.bank)) {
    const now = after.bank[id];
    if (!now) continue;
    for (const field of Object.keys(was)) {
      if (field in now && now[field] !== was[field]) {
        (byField[field] = byField[field] || []).push(id);
        changed.add(id);
      }
    }
  }
  console.log(`\nBhajans in the Songbook whose content the start-up changed: ${changed.size}`);
  for (const [field, ids] of Object.entries(byField)) {
    const outside = ids.filter((id) => !seedIds.has(id));
    console.log(`  ${field}: ${ids.length}${outside.length ? ` (${outside.length} of them not in master_bhajans.json)` : ""}`);
    console.log(`    ids: ${list(ids)}`);
  }
  if (changed.size) {
    console.log("  A catalogue bhajan an admin corrected must not be here. Outside the catalogue, only deity names are");
    console.log("  expected to change (the start-up writes Anjaneya as Hanuman, Devi as Mata, and so on).");
  }
  console.log(`Bhajans kept as corrections: ${before.corrected ?? "(no column before)"} -> ${after.corrected ?? "-"}`);
  console.log(`Singers without a PIN: ${JSON.stringify(before.singersWithoutPin)} -> ${JSON.stringify(after.singersWithoutPin)}`);
  const unlinked = before.adminLinks.filter((link) => !after.adminLinks.some((now) => now.id === link.id && now.singer_id === link.singer_id));
  console.log(`Admin accounts whose singer link was removed: ${unlinked.length ? unlinked.map((link) => link.username).join(", ") : "none"}`);

  if (keep) {
    console.log(`\nKept: ${workDir}`);
  } else {
    fs.rmSync(workDir, { recursive: true, force: true });
    console.log("\nThe copy was deleted (it holds personal data). --keep keeps it.");
  }
  process.exit(failure ? 1 : 0);
})().catch((err) => {
  console.error("Rehearsal failed:", err);
  process.exit(1);
});
