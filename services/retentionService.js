/**
 * How long visitors' details are kept (audit P3.10).
 *
 * The activity log keeps a row per page view with the visitor's IP address and browser. After
 * ACTIVITY_DETAILS_DAYS the row stays (the Activity Monitor and analytics still count it) but its IP
 * address and browser are cleared. Presence rows (who is online now) not seen for PRESENCE_DAYS are
 * removed, as the super admins' manual purge does. Deleting old activity rows themselves stays manual
 * (Activity Monitor, "Purge", super admins).
 *
 * Runs a few minutes after start-up and then every 6 hours; never under test unless called directly.
 */
const { Op } = require("sequelize");
const ActivityLog = require("../models/ActivityLog");
const UserPresence = require("../models/UserPresence");

const ACTIVITY_DETAILS_DAYS = 30;
const PRESENCE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_AFTER_MS = 5 * 60 * 1000;
const RUN_EVERY_MS = 6 * 60 * 60 * 1000;

async function applyRetention(now = Date.now()) {
  const detailsBefore = new Date(now - ACTIVITY_DETAILS_DAYS * DAY_MS);
  const [cleared] = await ActivityLog.update(
    { ip_address: null, user_agent: null },
    {
      where: {
        created_at: { [Op.lt]: detailsBefore },
        [Op.or]: [{ ip_address: { [Op.ne]: null } }, { user_agent: { [Op.ne]: null } }]
      },
      silent: true // keeps updated_at: this is housekeeping, not an edit
    }
  );
  const removedPresence = await UserPresence.destroy({
    where: { last_seen_at: { [Op.lt]: new Date(now - PRESENCE_DAYS * DAY_MS) } }
  });
  return { cleared, removedPresence };
}

let firstTimer = null;
let repeatTimer = null;

function runQuietly() {
  applyRetention()
    .then(({ cleared, removedPresence }) => {
      if (cleared || removedPresence) {
        console.log(
          `[Retention] Cleared the IP address and browser of ${cleared} activity rows older than ${ACTIVITY_DETAILS_DAYS} days; removed ${removedPresence} presence rows.`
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
  ACTIVITY_DETAILS_DAYS,
  PRESENCE_DAYS
};
