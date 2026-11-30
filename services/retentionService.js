/**
 * How long visitors' activity is kept (audit P3.10; decided 2026-11-30).
 *
 * The activity log keeps a row per page view with the visitor's IP address and browser. Rows older than
 * ACTIVITY_DAYS are deleted (they were kept with the IP address and browser cleared), so the Activity Monitor
 * counts the last 30 days. Presence rows (who is online now) not seen for PRESENCE_DAYS are removed, as the
 * super admins' manual purge does. The admin audit log (admin_audit_log) is a separate table and is kept.
 *
 * Runs a few minutes after start-up and then every 6 hours; never under test unless called directly.
 */
const { Op } = require("sequelize");
const ActivityLog = require("../models/ActivityLog");
const UserPresence = require("../models/UserPresence");

const ACTIVITY_DAYS = 30;
const PRESENCE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_AFTER_MS = 5 * 60 * 1000;
const RUN_EVERY_MS = 6 * 60 * 60 * 1000;

async function applyRetention(now = Date.now()) {
  const deleted = await ActivityLog.destroy({
    where: { created_at: { [Op.lt]: new Date(now - ACTIVITY_DAYS * DAY_MS) } }
  });
  const removedPresence = await UserPresence.destroy({
    where: { last_seen_at: { [Op.lt]: new Date(now - PRESENCE_DAYS * DAY_MS) } }
  });
  return { deleted, removedPresence };
}

let firstTimer = null;
let repeatTimer = null;

function runQuietly() {
  applyRetention()
    .then(({ deleted, removedPresence }) => {
      if (deleted || removedPresence) {
        console.log(
          `[Retention] Deleted ${deleted} activity rows older than ${ACTIVITY_DAYS} days and ${removedPresence} presence rows.`
        );
      }
    })
    .catch((err) => console.error("[Retention] Failed:", err && err.message));
}

function startRetentionSchedule() {
  if (process.env.NODE_ENV === "test" || firstTimer || repeatTimer) return;
  firstTimer = setTimeout(() => {
    firstTimer = null;
    runQuietly();
    repeatTimer = setInterval(runQuietly, RUN_EVERY_MS);
    if (repeatTimer.unref) repeatTimer.unref();
  }, FIRST_RUN_AFTER_MS);
  if (firstTimer.unref) firstTimer.unref();
}

function stopRetentionSchedule() {
  if (firstTimer) clearTimeout(firstTimer);
  if (repeatTimer) clearInterval(repeatTimer);
  firstTimer = null;
  repeatTimer = null;
}

module.exports = {
  applyRetention,
  startRetentionSchedule,
  stopRetentionSchedule,
  ACTIVITY_DAYS,
  PRESENCE_DAYS
};
