const { getLatestBulletins, CATEGORY_INFO } = require("./bulletinController");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionPermission = require("../models/SessionPermission");
const SessionMeta = require("../models/SessionMeta");
const {
  getThursdaySubmissionStatus,
  getLocalDateStr,
  isSessionActiveOrUpcoming,
  getWesternScale
} = require("../services/helpers");
const { sessionTimes } = require("../services/sessionTimes");
const { sortLineup } = require("../services/lineup");
const { Sequelize } = require("sequelize");

const ORDINAL = (n) => {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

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
  const isShellFragment =
    req.headers["x-app-shell"] === "1" || req.query._fragment === "1";
  const isIframe =
    req.query._embed === "1" ||
    req.query.embed === "1" ||
    req.headers["sec-fetch-dest"] === "iframe" ||
    (Boolean(req.headers["referer"]) && req.headers["referer"].includes("_embed=1"));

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
          label: sp.description || (sp.type === "festival" ? "Festival bhajans" : "Special session"),
          tag: sp.type === "festival" ? "Festival" : "Special"
        });
      }
    }

    // 2. Today's Thursday session, while it is on
    if (thuStatus.isThursdayLiveActive && !sessionDatesMap.has(thuStatus.todayStr)) {
      sessionDatesMap.set(thuStatus.todayStr, { date: thuStatus.todayStr, type: "regular", label: "Thursday bhajans", tag: "This Thursday" });
    }

    // 3. The coming Thursday (open for marking, or opening at 8 PM today)
    const upcomingThuDate = thuStatus.openThursday || thuStatus.nextThursdayDate;
    if (upcomingThuDate && !sessionDatesMap.has(upcomingThuDate)) {
      sessionDatesMap.set(upcomingThuDate, { date: upcomingThuDate, type: "regular", label: "Thursday bhajans", tag: "This Thursday" });
    }

    const sortedEntries = Array.from(sessionDatesMap.values()).sort((a, b) => a.date.localeCompare(b.date));
    const dateKeys = sortedEntries.map((s) => s.date);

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
      const [y, m, d] = s.date.split("-").map(Number);
      const day = new Date(Date.UTC(y, m - 1, d, 12));
      const times = sessionTimes(s.date, { special: Boolean(s.special), description: s.description });
      const entry = {
        ...s,
        times,
        formattedDate: day.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }),
        longDate: day.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }),
        month: day.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }).toUpperCase(),
        dayOfMonth: d,
        weekday: day.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" }).toUpperCase(),
        startTime: times.startsAt
          ? times.startsAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })
          : "",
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
        yourOffering = {
          slot: at + 1,
          ordinal: ORDINAL(at + 1),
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
    showLoader: !isIframe && !isShellFragment,
    pageTitle: "Home",
    page: "home",
    pageCSS: null,
    bulletins: bulletins.slice(0, 3).map((b) => ({
      id: b.id,
      title: b.title,
      category: b.category,
      categoryLabel: (CATEGORY_INFO[b.category] && CATEGORY_INFO[b.category].label) || "Notice",
      isPinned: Boolean(b.is_pinned),
      date: b.published_at ? new Date(b.published_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" }) : "",
      summary: (() => {
        const text = plainText(b.content);
        return text.length > 140 ? `${text.slice(0, 137).trimEnd()}…` : text;
      })()
    })),
    CATEGORY_INFO,
    upcomingSession,
    upcomingSessions,
    yourOffering,
    greetingName: singer ? firstName(singer.name) : admin ? firstName(admin.display_name || admin.username) : "",
    isAdminVisitor: Boolean(admin)
  });
};

// About Bhajan Planner (redesign R2.7, from My Hub): what the app is for, and the credits of Swami's photos (from
// public/images/swami/credits.json) and of the fonts.
exports.about = (req, res) => {
  const { CREDITS } = require("../services/photoCredits");
  res.render("about", { pageTitle: "About Bhajan Planner", photos: CREDITS.photos, pageCSS: null });
};
