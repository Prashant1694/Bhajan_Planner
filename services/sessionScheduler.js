// ============================================================
// Session Scheduler — Bhajan Planner
// Periodic check that generates deadline reminders and
// schedule-published notifications using the existing
// session lifecycle (getThursdaySubmissionStatus, SessionMeta,
// SessionPermission). NOT a competing scheduler.
// ============================================================

const { Sequelize } = require("sequelize");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionPermission = require("../models/SessionPermission");
const SessionMeta = require("../models/SessionMeta");
const Singer = require("../models/Singer");
const { getThursdaySubmissionStatus, getLocalDateStr, normalizeName } = require("./helpers");
const notificationService = require("./notificationService");
const notificationTexts = require("./notificationTexts");

const CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const REMINDER_HOURS_BEFORE = 6; // Send deadline reminder 6 hours before midnight lock

let schedulerTimer = null;

// ── Start the scheduler ──────────────────────────────────────
// Calling it again while it runs does nothing: each extra call used to add another timer (the
// old Import Sessions page re-ran the whole start-up on every import).
// A session's "marking closes soon" or "the lineup is out" notification, in each singer's language (multilingual
// module L8): "Thursday" and "10 December" said in each; the English as it always was.
function sessionWords(ymd, titleKey, bodyKey) {
  return notificationTexts.inEveryLanguage((tr) => ({
    title: tr.t(titleKey),
    body: tr.t(bodyKey, { weekday: notificationTexts.weekdayOf(tr, ymd), date: notificationTexts.dayMonthOf(tr, ymd) })
  }));
}

function startSessionScheduler() {
  if (process.env.NODE_ENV === "test") return;
  if (schedulerTimer) return;
  console.log("[Scheduler] Session lifecycle scheduler started (interval: 15 min)");
  // Run immediately on startup to catch anything missed during downtime
  runSchedulerCheck().catch((err) => console.error("[Scheduler] Initial check failed:", err));
  // Then run periodically
  schedulerTimer = setInterval(() => {
    runSchedulerCheck().catch((err) => console.error("[Scheduler] Periodic check failed:", err));
  }, CHECK_INTERVAL_MS);
  if (schedulerTimer && typeof schedulerTimer.unref === "function") {
    schedulerTimer.unref();
  }
}

// ── Stop the scheduler ───────────────────────────────────────
function stopSessionScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

// ── Main scheduler check ─────────────────────────────────────
async function runSchedulerCheck() {
  try {
    await checkDeadlineReminders();
    await checkSchedulePublished();
  } catch (error) {
    console.error("[Scheduler] Check error:", error);
  }
}

// The ids of singers who need no "marking closes" push for a date: they marked a bhajan (or sing one as a
// partner), or told the coordinators they are away that day (My Hub's "Away on a Thursday?").
async function singersWithNothingToMark(sessionDate) {
  const entries = await BhajanSubmission.findAll({
    where: { session_date: sessionDate },
    attributes: ["singer_name", "partner_name"],
    raw: true
  });
  const marked = new Set();
  for (const entry of entries) {
    if (entry.singer_name) marked.add(normalizeName(entry.singer_name));
    if (entry.partner_name) marked.add(normalizeName(entry.partner_name));
  }
  const singers = await Singer.findAll({ attributes: ["id", "name", "unavailable_dates"], raw: true });
  return singers
    .filter((singer) => {
      if (marked.has(normalizeName(singer.name))) return true;
      try {
        const away = JSON.parse(singer.unavailable_dates || "[]");
        return Array.isArray(away) && away.includes(sessionDate);
      } catch {
        return false;
      }
    })
    .map((singer) => singer.id);
}

// ── Check if deadline reminders need to be sent ──────────────
async function checkDeadlineReminders() {
  const now = new Date();
  const todayStr = getLocalDateStr(now);
  const status = getThursdaySubmissionStatus(now);

  // Collect all upcoming session dates that need reminders
  const upcomingSessions = [];

  // Regular Thursday session
  if (status.openThursday) {
    upcomingSessions.push({
      date: status.openThursday,
      label: "Thursday"
    });
  }

  // Special/Festival sessions
  const specialDays = await SessionPermission.findAll({
    where: { date: { [Sequelize.Op.gt]: todayStr } },
    order: [["date", "ASC"]]
  });
  specialDays.forEach((p) => {
    upcomingSessions.push({
      date: p.date,
      label: p.description || (p.type === "festival" ? "Festival" : "Special")
    });
  });

  for (const session of upcomingSessions) {
    // Calculate hours until session date (midnight lock)
    const sessionMidnight = new Date(session.date + "T00:00:00+05:30");
    const hoursUntil = (sessionMidnight - now) / (1000 * 60 * 60);

    // Send reminder when within REMINDER_HOURS_BEFORE window (but not after the lock)
    if (hoursUntil > 0 && hoursUntil <= REMINDER_HOURS_BEFORE) {
      // Locked by the coordinators: nothing is left to mark, so no reminder (release plan S2.4).
      const meta = await SessionMeta.findByPk(session.date, { raw: true });
      if (meta && meta.is_locked) continue;
      const eventKey = `submission_deadline_reminder:${session.date}`;
      // Only singers with something to do get the push: not those who marked (or sing as a partner), nor those
      // away that day. The bell shows the reminder to everyone.
      const nothingToMark = await singersWithNothingToMark(session.date);

      const result = await notificationService.createAndBroadcast({
        type: "deadline_reminder",
        // In each singer's language (multilingual module L8): "Thursday", "10 December" in each.
        texts: sessionWords(session.date, "srv.push.deadline.title", "srv.push.deadline.body"),
        link: `/session-link?session_date=${session.date}`,
        eventKey,
        // (A phone linked to no singer still gets it: NOT IN leaves out a null singer_id.)
        pushWhere: nothingToMark.length
          ? { [Sequelize.Op.or]: [{ singer_id: null }, { singer_id: { [Sequelize.Op.notIn]: nothingToMark } }] }
          : null,
        // Worthless once the window has closed: a phone that comes online later does not get it.
        ttlSeconds: Math.max(60, Math.floor((sessionMidnight - now) / 1000))
      });

      if (result.created) {
        console.log(`[Scheduler] Created deadline reminder for ${session.date}`);
      }
    }
  }
}

// ── Check if schedule-published notifications need to be sent ─
async function checkSchedulePublished() {
  const now = new Date();
  const todayStr = getLocalDateStr(now);

  // Find sessions that are now past (locked by date) and have submissions
  // Look back up to 7 days to catch anything missed during downtime
  const sevenDaysAgo = new Date(now);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  const sevenDaysAgoStr = getLocalDateStr(sevenDaysAgo);

  // Find session dates that have submissions and are past
  const sessions = await BhajanSubmission.findAll({
    attributes: [[Sequelize.fn("DISTINCT", Sequelize.col("session_date")), "session_date"]],
    where: {
      session_date: {
        [Sequelize.Op.between]: [sevenDaysAgoStr, todayStr]
      }
    },
    raw: true
  });

  for (const session of sessions) {
    const sessionDate = session.session_date;

    // Only trigger if session date has passed (auto-locked)
    if (todayStr < sessionDate) continue;

    const eventKey = `schedule_published:${sessionDate}`;

    const result = await notificationService.createAndBroadcast({
      type: "schedule_published",
      texts: sessionWords(sessionDate, "srv.push.lineup.title", "srv.push.lineup.body"),
      link: `/plan-view?session_date=${sessionDate}`,
      eventKey
    });

    if (result.created) {
      console.log(`[Scheduler] Created schedule-published notification for ${sessionDate}`);
    }
  }
}

// ── Trigger schedule-published for a specific date (manual lock) ──
async function triggerSchedulePublished(sessionDate) {
  const eventKey = `schedule_published:${sessionDate}`;

  const result = await notificationService.createAndBroadcast({
    type: "schedule_published",
    texts: sessionWords(sessionDate, "srv.push.lineup.title", "srv.push.lineup.body"),
    link: `/plan-view?session_date=${sessionDate}`,
    eventKey
  });

  if (result.created) {
    console.log(`[Scheduler] Manual lock triggered schedule-published for ${sessionDate}`);
  }

  return result;
}

function isSessionSchedulerRunning() {
  return Boolean(schedulerTimer);
}

module.exports = {
  startSessionScheduler,
  stopSessionScheduler,
  isSessionSchedulerRunning,
  runSchedulerCheck,
  triggerSchedulePublished,
  singersWithNothingToMark
};
