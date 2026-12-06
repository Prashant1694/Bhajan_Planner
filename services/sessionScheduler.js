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
const { sessionTimes, addDays } = require("./sessionTimes");
const { sortLineup } = require("./lineup");
const { isInactive } = require("./notMarked");

const CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const REMINDER_HOURS_BEFORE = 6; // Send deadline reminder 6 hours before midnight lock
// "Marking is open" goes in the first 3 hours after marking opens (8 PM on the Thursday before): a server that was
// down at 8 PM still sends it that evening, never days later (release plan S7a).
const MARKING_OPEN_WINDOW_MS = 3 * 60 * 60 * 1000;
// "You sing tonight" (release plan S7a, question 4): at 5 PM on the session's day, or 2 h 30 min before a session
// that starts earlier; until the session starts (3 hours when its start is not known).
const SING_TONIGHT_HOUR = 17;
const SING_TONIGHT_BEFORE_MS = 150 * 60 * 1000;
const SING_TONIGHT_UNKNOWN_START_MS = 3 * 60 * 60 * 1000;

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
  // Each on its own: one failing does not hold up the other.
  for (const check of [checkMarkingOpen, checkSingTonight]) {
    try {
      await check();
    } catch (error) {
      console.error(`[Scheduler] ${check.name} failed:`, error);
    }
  }
}

// The ids of singers who need no "marking closes" push for a date: they marked a bhajan (or sing one as a
// partner), or told the coordinators they are away that day (My Hub's "Away on a Thursday?"), or the coordinators
// marked them as not singing these days (release plan S8a).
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
  const singers = await Singer.findAll({ attributes: ["id", "name", "unavailable_dates", "is_active"], raw: true });
  return singers
    .filter((singer) => {
      if (marked.has(normalizeName(singer.name)) || isInactive(singer)) return true;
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
      // Cancelled (release plan S8d): no reminder either.
      if (meta && (meta.is_locked || meta.cancelled_at)) continue;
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

// ── "Marking is open" (release plan S7a) ─────────────────────
// At 8 PM on Thursday marking opens for the next Thursday: one push, in each singer's language, to the singers who
// have not marked yet and are not away that day. Not when the coordinators locked that session already.
async function checkMarkingOpen(now = new Date()) {
  const date = getThursdaySubmissionStatus(now).openThursday;
  if (!date) return null;
  const { opensAt } = sessionTimes(date);
  if (!opensAt || now < opensAt || now - opensAt > MARKING_OPEN_WINDOW_MS) return null;
  const meta = await SessionMeta.findByPk(date, { raw: true });
  if (meta && (meta.is_locked || meta.cancelled_at)) return null;
  const nothingToMark = await singersWithNothingToMark(date);
  const result = await notificationService.createAndBroadcast({
    type: "marking_open",
    texts: notificationTexts.inEveryLanguage((tr) => ({
      title: tr.t("srv.push.markingOpen.title"),
      body: tr.t("srv.push.markingOpen.body", {
        weekday: notificationTexts.weekdayOf(tr, date),
        date: notificationTexts.dayMonthOf(tr, date),
        closes: notificationTexts.weekdayOf(tr, addDays(date, -1))
      })
    })),
    link: `/session-link?session_date=${date}`,
    eventKey: `marking_open:${date}`,
    pushWhere: nothingToMark.length
      ? { [Sequelize.Op.or]: [{ singer_id: null }, { singer_id: { [Sequelize.Op.notIn]: nothingToMark } }] }
      : null,
    ttlSeconds: 12 * 60 * 60
  });
  if (result.created) console.log(`[Scheduler] Marking is open for ${date}: push sent`);
  return result;
}

// ── "You sing tonight" (release plan S7a) ────────────────────
// On a session's day, each singer in its lineup (and each partner) gets one push of their own: their place in the
// lineup, the bhajan and its scale, when the session starts, and a tap to the bhajan's page (its words, the Sing
// view and the tanpura). A singer with two bhajans gets one push naming both.
function singTonightWindow(today, times) {
  const fivePm = new Date(`${today}T${String(SING_TONIGHT_HOUR).padStart(2, "0")}:00:00+05:30`);
  if (!times.startsAt) return { from: fivePm, until: new Date(fivePm.getTime() + SING_TONIGHT_UNKNOWN_START_MS) };
  const from = new Date(Math.min(fivePm.getTime(), times.startsAt.getTime() - SING_TONIGHT_BEFORE_MS));
  return { from, until: times.startsAt };
}

async function checkSingTonight(now = new Date()) {
  const today = getLocalDateStr(now);
  const special = await SessionPermission.findOne({ where: { date: today }, raw: true });
  const isThursday = new Date(`${today}T12:00:00+05:30`).getUTCDay() === 4;
  if (!special && !isThursday) return [];
  const times = sessionTimes(today, { special: Boolean(special), description: special ? special.description || "" : "" });
  const { from, until } = singTonightWindow(today, times);
  if (now < from || now >= until) return [];

  const entries = await BhajanSubmission.findAll({ where: { session_date: today }, raw: true });
  if (!entries.length) return [];
  const lineup = sortLineup(entries);
  const singers = await Singer.findAll({ attributes: ["id", "name"], raw: true });
  const idByName = new Map(singers.map((s) => [normalizeName(s.name), s.id]));

  // singer id -> [{ place, entry }], in lineup order.
  const parts = new Map();
  lineup.forEach((entry, index) => {
    const ids = new Set([entry.singer_name, entry.partner_name].filter(Boolean).map((name) => idByName.get(normalizeName(name))));
    for (const id of ids) {
      if (!id) continue;
      if (!parts.has(id)) parts.set(id, []);
      parts.get(id).push({ place: index + 1, entry });
    }
  });

  const results = [];
  for (const [singerId, mine] of parts) {
    // One bhajan from the Songbook: its page (the words, the Sing view, the tanpura); otherwise the lineup.
    const one = mine.length === 1 && Number(mine[0].entry.master_id) > 0 ? mine[0].entry.master_id : null;
    const texts = notificationTexts.inEveryLanguage((tr) => ({
      title: times.startsAt ? tr.t("srv.push.singTonight.title", { time: tr.date(times.startsAt, "time") }) : tr.t("srv.push.singTonight.titleNoTime"),
      body: tr.t(one ? "srv.push.singTonight.body" : "srv.push.singTonight.bodyPlan", {
        items: mine
          .map(({ place, entry }) => {
            const scale = String(entry.scale || "").trim();
            const words = { place, count: lineup.length, title: String(entry.title || "").trim() };
            return scale ? tr.t("srv.push.singTonight.item", { ...words, scale }) : tr.t("srv.push.singTonight.itemNoScale", words);
          })
          .join("; ")
      })
    }));
    const result = await notificationService.createPersonalized({
      type: "sing_tonight",
      texts,
      link: one ? `/bhajan/${one}` : `/plan-view?session_date=${today}`,
      eventKey: `sing_tonight:${today}:${singerId}`,
      singerId,
      ttlSeconds: Math.max(60, Math.floor((until - now) / 1000))
    });
    results.push(result);
  }
  const created = results.filter((r) => r.created).length;
  if (created) console.log(`[Scheduler] "You sing tonight" sent to ${created} singer(s) for ${today}`);
  return results;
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
  singersWithNothingToMark,
  checkMarkingOpen,
  checkSingTonight,
  singTonightWindow
};
