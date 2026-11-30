/**
 * What happened when the app went down (audit P3.1).
 *
 * A fatal error (an uncaught exception, or a start-up that fails) writes a small note next to the database
 * file, synchronously, before the process exits: `<database>.last-crash.json`. On Railway that is on the
 * volume (/data), so it survives the restart. The next start reports it once (a warning in the log and a
 * SERVER_CRASH row in the audit log, which super admins read at /admin/audit-log) and removes it.
 */
const fs = require("fs");
const path = require("path");

const SYSTEM_ACTOR = { session: { admin: { username: "system (server)", role: "" } }, ip: null };

function notePath() {
  const sequelize = require("../config/database");
  const storage = sequelize.options && sequelize.options.storage;
  if (!storage || storage === ":memory:") return null;
  return `${path.resolve(storage)}.last-crash.json`;
}

function describe(err) {
  if (err instanceof Error) {
    return {
      name: String(err.name || "Error").slice(0, 100),
      message: String(err.message || "").slice(0, 2000),
      stack: String(err.stack || "").slice(0, 8000)
    };
  }
  return { name: typeof err, message: String(err).slice(0, 2000), stack: "" };
}

/** Writes the note for a fatal error; returns its path, or null when it could not be written. */
function writeCrashNote(kind, err) {
  const file = notePath();
  if (!file) return null;
  try {
    const note = { kind: String(kind).slice(0, 60), at: new Date().toISOString(), pid: process.pid, ...describe(err) };
    fs.writeFileSync(file, `${JSON.stringify(note, null, 2)}\n`);
    return file;
  } catch {
    return null;
  }
}

/** At start-up: reports the note the previous run left, then removes it. Never throws. */
async function reportPreviousCrash(logger) {
  const file = notePath();
  if (!file || !fs.existsSync(file)) return null;
  let note;
  try {
    note = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    note = { kind: "unknown", message: "The crash note could not be read." };
  }
  try {
    if (logger) logger.warn({ crash: note }, "The previous run of the app ended in a crash");
    const { recordAudit } = require("./auditLog");
    await recordAudit(
      SYSTEM_ACTOR,
      "SERVER_CRASH",
      note.kind || "crash",
      `${note.at || "unknown time"}: ${note.name || "Error"}: ${note.message || ""}`
    );
  } catch {
    // reporting never stops the start
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // removed meanwhile
  }
  return note;
}

module.exports = { writeCrashNote, reportPreviousCrash, notePath };
