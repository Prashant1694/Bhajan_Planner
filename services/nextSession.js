// The admin sidebar's "Next session" card (redesign R4.1): the first session from today on (a special session, or the
// Thursday), when it starts, where marking for it stands and how many bhajans are marked. The same rules as Home's
// session card (controllers/homeController.js, services/sessionTimes.js); kept for 30 s, as it is on every admin page.
"use strict";

const { Sequelize } = require("sequelize");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionMeta = require("../models/SessionMeta");
const SessionPermission = require("../models/SessionPermission");
const { getLocalDateStr, getThursdaySubmissionStatus, isSessionActiveOrUpcoming } = require("./helpers");
const { sessionTimes } = require("./sessionTimes");

const KEEP_MS = 30000;
let kept = { value: null, at: 0 };

const STATE_WORDS = {
  live: "Live now",
  today: "Today",
  locked: "Locked",
  opens: "Marking opens soon",
  closed: "Marking closed",
  open: "Marking open"
};

function stateOf(date, times, now, todayStr, locked) {
  if (date === todayStr) return times.startsAt && now >= times.startsAt && now <= times.endsAt ? "live" : "today";
  if (locked) return "locked";
  if (times.opensAt && now < times.opensAt) return "opens";
  if (now >= times.closesAt) return "closed";
  return "open";
}

async function compute(now) {
  const todayStr = getLocalDateStr(now);
  const thu = getThursdaySubmissionStatus(now);
  const specials = await SessionPermission.findAll({
    where: { date: { [Sequelize.Op.gte]: todayStr } },
    order: [["date", "ASC"]],
    limit: 3,
    raw: true
  });
  const candidates = specials
    .filter((s) => isSessionActiveOrUpcoming(s.date, s.description))
    .map((s) => ({ date: s.date, special: true, description: s.description || "" }));
  const thursday = thu.isThursdayLiveActive ? thu.todayStr : thu.openThursday || thu.nextThursdayDate;
  if (thursday && !candidates.some((c) => c.date === thursday)) candidates.push({ date: thursday, special: false, description: "" });
  candidates.sort((a, b) => a.date.localeCompare(b.date));
  // A cancelled session is not the next one (release plan S8d).
  const cancelled = await require("./sessionCancel").cancelledAmong(candidates.map((c) => c.date));
  const first = candidates.find((c) => !cancelled.has(c.date));
  if (!first) return null;

  const [count, meta] = await Promise.all([
    BhajanSubmission.count({ where: { session_date: first.date } }),
    SessionMeta.findOne({ where: { session_date: first.date }, attributes: ["is_locked"], raw: true })
  ]);
  const times = sessionTimes(first.date, { special: first.special, description: first.description });
  const [y, m, d] = first.date.split("-").map(Number);
  const noon = new Date(Date.UTC(y, m - 1, d, 12));
  const state = stateOf(first.date, times, now, todayStr, Boolean(meta && meta.is_locked));
  return {
    date: first.date,
    special: first.special,
    day: noon.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }),
    time: times.startsAt ? times.startsAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "",
    state,
    stateWords: STATE_WORDS[state] || "",
    count,
    href: `/admin/date/${first.date}`
  };
}

/** The next session for the admin sidebar, or null; never throws (a failed lookup shows no card). */
async function nextSessionCard(now = new Date()) {
  if (kept.at && Date.now() - kept.at < KEEP_MS) return kept.value;
  try {
    const value = await compute(now);
    kept = { value, at: Date.now() };
    return value;
  } catch (_) {
    return null;
  }
}

function forgetNextSession() {
  kept = { value: null, at: 0 };
}

// stateOf and STATE_WORDS are also the session console's banner (release plan S2.5): one rule for both.
module.exports = { nextSessionCard, forgetNextSession, stateOf, STATE_WORDS };
