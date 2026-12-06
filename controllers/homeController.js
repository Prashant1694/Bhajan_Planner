const { getLatestBulletins, CATEGORY_INFO } = require("./bulletinController");
const bulletinText = require("../services/bulletinText");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionPermission = require("../models/SessionPermission");
const SessionMeta = require("../models/SessionMeta");
const {
  getThursdaySubmissionStatus,
  getLocalDateStr,
  isSessionActiveOrUpcoming,
  getWesternScale
} = require("../services/helpers");
const { sessionTimes, addDays } = require("../services/sessionTimes");
const { sortLineup } = require("../services/lineup");
const { mayChange } = require("../services/myEntries");
const i18n = require("../services/i18n");
const { Sequelize } = require("sequelize");

const sameName = (a, b) =>
  String(a || "")
    .trim()
    .toLowerCase() ===
  String(b || "")
    .trim()
    .toLowerCase();

// A bulletin's words without its markup, for a short summary.
function plainText(html) {
  return String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Days from one date to another (YYYY-MM-DD, India).
function daysBetween(fromStr, toStr) {
  const [y1, m1, d1] = fromStr.split("-").map(Number);
  const [y2, m2, d2] = toStr.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

// Where a session stands now (redesign R2.2): its day ("today", "live" while it runs), locked by the coordinators,
// marking not open yet ("opens"), open, or closed (from 11:59 PM the night before).
function sessionState(session, now, todayStr, lockedDates) {
  const t = session.times;
  if (session.date === todayStr) {
    if (t.startsAt && now >= t.startsAt && now <= t.endsAt) return "live";
    return "today";
  }
  if (lockedDates.has(session.date)) return "locked";
  if (t.opensAt && now < t.opensAt) return "opens";
  if (now >= t.closesAt) return "closed";
  return "open";
}

exports.home = async (req, res) => {
  // The page's language (multilingual module L2): its words, dates and the place in the lineup ("2nd").
  const tr = res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE);
  const t = tr.t;
  const now = new Date();
  const todayStr = getLocalDateStr();
  const thuStatus = getThursdaySubmissionStatus();
  const singer = res.locals.currentSinger || null;
  const admin = res.locals.currentAdmin || req.session?.admin || null;

  const [bulletinsResult, specialSessionsResult] = await Promise.allSettled([
    getLatestBulletins(5),
    SessionPermission.findAll({
      where: { date: { [Sequelize.Op.gte]: todayStr } },
      order: [["date", "ASC"]],
      limit: 3,
      raw: true
    })
  ]);

  const bulletins = bulletinsResult.status === "fulfilled" ? bulletinsResult.value : [];
  if (bulletinsResult.status === "rejected") {
    console.error("Failed to load bulletins for home page:", bulletinsResult.reason?.message);
  }

  let upcomingSessions = [];
  // Sessions the coordinators cancelled or moved (release plan S8d): a line each on Home, not a session card.
  const cancelledSessions = [];
  let yourOffering = null;
  try {
    const specialSessions =
      specialSessionsResult.status === "fulfilled" ? specialSessionsResult.value : [];
    const sessionDatesMap = new Map();

    // 1. Add active / upcoming special sessions
    for (const sp of specialSessions) {
      if (isSessionActiveOrUpcoming(sp.date, sp.description)) {
        sessionDatesMap.set(sp.date, {
          date: sp.date,
          type: sp.type || "special",
          special: true,
          description: sp.description || "",
          label: sp.description || (sp.type === "festival" ? t("home.label.festival") : t("home.label.special")),
          tag: sp.type === "festival" ? t("home.tag.festival") : t("home.tag.special")
        });
      }
    }

    // 2. Today's Thursday session, while it is on
    if (thuStatus.isThursdayLiveActive && !sessionDatesMap.has(thuStatus.todayStr)) {
      sessionDatesMap.set(thuStatus.todayStr, { date: thuStatus.todayStr, type: "regular", label: t("home.session.thursday"), tag: t("home.tag.thisThursday") });
    }

    // 3. The coming Thursday (open for marking, or opening at 8 PM today)
    const upcomingThuDate = thuStatus.openThursday || thuStatus.nextThursdayDate;
    if (upcomingThuDate && !sessionDatesMap.has(upcomingThuDate)) {
      sessionDatesMap.set(upcomingThuDate, { date: upcomingThuDate, type: "regular", label: t("home.session.thursday"), tag: t("home.tag.thisThursday") });
    }

    const sortedEntries = Array.from(sessionDatesMap.values()).sort((a, b) => a.date.localeCompare(b.date));
    const dateKeys = sortedEntries.map((s) => s.date);
    const cancelled = dateKeys.length ? await require("../services/sessionCancel").cancelledAmong(dateKeys) : new Map();

    // How many are marked for each (one GROUP BY), and which ones the coordinators locked.
    const countByDate = new Map();
    const lockedDates = new Set();
    if (dateKeys.length > 0) {
      const [countRows, lockedRows] = await Promise.all([
        BhajanSubmission.findAll({
          attributes: ["session_date", [Sequelize.fn("COUNT", Sequelize.col("id")), "cnt"]],
          where: { session_date: { [Sequelize.Op.in]: dateKeys } },
          group: ["session_date"],
          raw: true
        }),
        SessionMeta.findAll({ where: { session_date: dateKeys, is_locked: true }, attributes: ["session_date"], raw: true })
      ]);
      countRows.forEach((r) => countByDate.set(r.session_date, parseInt(r.cnt, 10) || 0));
      lockedRows.forEach((r) => lockedDates.add(r.session_date));
    }

    for (const s of sortedEntries) {
      if (cancelled.has(s.date)) {
        const c = cancelled.get(s.date);
        cancelledSessions.push({ date: s.date, longDate: tr.date(s.date, "weekdayDayMonth"), note: c.note, movedTo: c.movedTo ? tr.date(c.movedTo, "weekdayDayMonth") : "" });
        continue;
      }
      const d = Number(s.date.split("-")[2]);
      const times = sessionTimes(s.date, { special: Boolean(s.special), description: s.description });
      const entry = {
        ...s,
        times,
        formattedDate: tr.date(s.date, "weekdayShortDayMonth"),
        longDate: tr.date(s.date, "weekdayDayMonth"),
        month: tr.date(s.date, "monthShort").toUpperCase(),
        dayOfMonth: d,
        weekday: tr.date(s.date, "weekdayShort").toUpperCase(),
        startTime: times.startsAt ? tr.date(times.startsAt, "time") : "",
        // The day marking closes (11:59 PM the night before), for "Marking closes Wednesday at 11:59 PM."
        closesDay: tr.date(addDays(s.date, -1), "weekday"),
        daysAway: daysBetween(todayStr, s.date),
        submissionCount: countByDate.get(s.date) || 0,
        isLocked: lockedDates.has(s.date)
      };
      entry.state = sessionState(entry, now, todayStr, lockedDates);
      // Kept for the old names some code reads (tests, the plan's links).
      entry.isOpen = entry.state === "open";
      entry.isLiveNow = entry.state === "live" || entry.state === "today";
      entry.opensAt8pmToday = entry.state === "opens";
      upcomingSessions.push(entry);
    }

    // The signed-in singer's bhajan in the first session, with its place in the lineup (the plan's order).
    const primary = upcomingSessions[0];
    if (singer && singer.name && primary && primary.submissionCount > 0) {
      const rows = sortLineup(await BhajanSubmission.findAll({ where: { session_date: primary.date }, raw: true }));
      const at = rows.findIndex((r) => sameName(r.singer_name, singer.name) || sameName(r.partner_name, singer.name));
      if (at >= 0) {
        const r = rows[at];
        const lead = sameName(r.singer_name, singer.name);
        // The singer who marked it may withdraw it or change it while marking is open (release plan S7b).
        const may = lead ? await mayChange(r, singer, { now, locked: primary.isLocked }) : { ok: false };
        yourOffering = {
          id: r.id,
          masterId: Number(r.master_id) > 0 ? Number(r.master_id) : null,
          canChange: may.ok,
          slot: at + 1,
          ordinal: tr.ordinal(at + 1),
          of: rows.length,
          title: r.title,
          scale: r.scale || "",
          key: getWesternScale(r.scale),
          speed: r.speed || "",
          deity: r.deity || "",
          withName: lead ? r.partner_name || "" : r.singer_name || "",
          isPartner: !lead
        };
      }
    }
  } catch (err) {
    console.error("Failed to compute upcoming sessions for dashboard:", err.message);
  }

  const upcomingSession = upcomingSessions[0] || null;
  const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";

  res.render("dashboard", {
    pageTitle: t("common.tab.home"),
    page: "home",
    pageCSS: null,
    bulletins: bulletins.slice(0, 3).map((b) => {
      // In the reader's language where the coordinators wrote it, else the English (L7).
      const own = bulletinText.inLanguage(b, tr.lang);
      const text = plainText(own.content);
      return {
        id: b.id,
        title: own.title,
        titleLang: own.titleLang,
        summaryLang: own.contentLang,
        category: b.category,
        categoryLabel: CATEGORY_INFO[b.category] ? t(`common.bulletin.category.${b.category}`) : t("common.bulletin.category.notice"),
        isPinned: Boolean(b.is_pinned),
        date: b.published_at ? tr.date(b.published_at, "dayMonthShort") : "",
        summary: text.length > 140 ? `${text.slice(0, 137).trimEnd()}…` : text
      };
    }),
    CATEGORY_INFO,
    upcomingSession,
    upcomingSessions,
    cancelledSessions,
    yourOffering,
    greetingName: singer ? firstName(singer.name) : admin ? firstName(admin.display_name || admin.username) : "",
    isAdminVisitor: Boolean(admin)
  });
};

// About Bhajan Planner (redesign R2.7, from My Hub): what the app is for, and the credits of Swami's photos (from
// public/images/swami/credits.json) and of the fonts.
exports.about = (req, res) => {
  const { CREDITS } = require("../services/photoCredits");
  const tr = res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE);
  const { version } = require("../package.json");
  res.render("about", { pageTitle: tr.t("hub.set.about"), photos: CREDITS.photos, version, pageCSS: null });
};

// Your data (release plan S9): what the app keeps, on the server and on the phone, why, who sees it, how long, and
// how to have it removed. Linked from sign-in, About, My Hub and the Reminders page; open to everyone.
exports.privacy = (req, res) => {
  const tr = res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE);
  res.render("privacy", { pageTitle: tr.t("privacy.title"), pageCSS: null });
};
