// My activity in plain words (redesign R3.4): each step the activity log recorded for the signed-in person, named
// the way the app names its places now, with an icon and a colour; grouped by day in the app's time zone, and the
// same step repeated in a row folded into one ("3 times"). Background requests (the app's own data calls) are not
// steps and are left out.
"use strict";

const { getLocalDateStr } = require("./helpers");

const TIMEZONE = process.env.APP_TIMEZONE || "Asia/Kolkata";
const TIME = new Intl.DateTimeFormat("en-GB", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: TIMEZONE });
const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: TIMEZONE });

// The places, by the page's address: [pattern, name, icon].
const PLACES = [
  [/^\/$/, "Home", "home"],
  [/^\/submit-form/, "Mark a bhajan", "mic"],
  [/^\/master-bank/, "the Songbook", "book"],
  [/^\/bhajan\//, "a bhajan's page", "note"],
  [/^\/(plan-view|live)/, "the Live Plan", "plan"],
  [/^\/(my-hub|singer\/hub)/, "My Hub", "user"],
  [/^\/database/, "the Archives", "archive"],
  [/^\/bulletins/, "the bulletins", "megaphone"],
  [/^\/my-reports/, "Reports and feedback", "flag"],
  [/^\/notification-settings/, "Reminders", "bell"],
  [/^\/about/, "About", "info"],
  [/^\/singer\/login/, "the sign-in page", "user"],
  [/^\/admin/, "the admin pages", "shield"]
];

function placeOf(url) {
  const hit = PLACES.find(([pattern]) => pattern.test(url));
  return hit ? { name: hit[1], icon: hit[2] } : null;
}

// What came after `marker` in a recorded sentence, or "".
function after(text, marker) {
  const at = text.indexOf(marker);
  return at === -1 ? "" : text.slice(at + marker.length).trim();
}

// One recorded step: { icon, tone, text }, or null for one that is not shown.
function stepOf(log) {
  const action = String(log.action || "");
  const details = String(log.details || "");
  const url = String(log.page_url || "").split("?")[0];
  switch (action) {
    case "SUBMIT_BHAJAN": {
      // A report goes to /api/reports/submit, which the log also names a submission: its own step says it better.
      if (url.startsWith("/api/reports")) return null;
      // `<name> submitted "<title>" for <deity>`
      const open = details.indexOf('submitted "');
      const close = details.lastIndexOf('"');
      const title = open !== -1 && close > open + 11 ? details.slice(open + 11, close) : "";
      const deity = close !== -1 ? after(details.slice(close + 1), "for ") : "";
      return {
        icon: "mic",
        tone: "sai",
        text: title && title !== "Bhajan" ? `Marked “${title}”${deity ? ` (${deity})` : ""}` : "Marked a bhajan"
      };
    }
    case "USER_LOGIN":
      return { icon: "user", tone: "shiva", text: "Signed in" };
    case "USER_LOGOUT":
      return { icon: "logout", tone: "other", text: "Signed out" };
    case "UPDATE_SONGBOOK":
      return { icon: "heart", tone: "devi", text: "Changed your saved bhajans" };
    case "UPDATE_SCALE": {
      const pitch = after(details, "scale to ");
      return { icon: "tanpura", tone: "krishna", text: pitch && pitch !== "default" ? `Set your usual pitch to ${pitch}` : "Changed your usual pitch" };
    }
    case "CHANGE_PIN":
      return { icon: "lock", tone: "ganesha", text: "Changed your PIN" };
    case "REPORT_SUBMITTED": {
      const code = (after(details, "Report ").split(" ")[0] || "").trim();
      return { icon: "flag", tone: "rama", text: code ? `Sent report ${code}` : "Sent a report" };
    }
    case "REORDER_SESSION":
      return { icon: "plan", tone: "other", text: "Changed the order of the lineup" };
    case "TOGGLE_LOCK":
      return { icon: "lock", tone: "other", text: "Locked or opened the lineup" };
    case "MODIFY_MASTER_BANK":
      return { icon: "book", tone: "other", text: "Changed the Songbook" };
    default:
      break;
  }
  if (action.startsWith("VIEW_")) {
    // The app's own data calls, and this page itself (opening it to read it is not news).
    if (url.startsWith("/api/") || url.startsWith("/my-activity")) return null;
    const place = placeOf(url);
    return { icon: place ? place.icon : "file", tone: "other", text: place ? `Opened ${place.name}` : "Opened a page" };
  }
  if (url === "/api/singer/availability") return { icon: "calendar", tone: "sai", text: "Changed the Thursdays you are away" };
  const place = placeOf(url);
  return { icon: "edit", tone: "other", text: place ? `Made a change in ${place.name}` : "Made a change" };
}

function dayLabel(date, now) {
  const day = getLocalDateStr(date);
  if (day === getLocalDateStr(now)) return "Today";
  if (day === getLocalDateStr(new Date(now.getTime() - 86400000))) return "Yesterday";
  return DAY.format(date).replace(",", "");
}

/**
 * The log rows (newest first) as days: [{ label, steps: [{ icon, tone, text, time, times }] }].
 */
function activityDays(logs, now = new Date()) {
  const days = [];
  let last = null;
  for (const log of logs || []) {
    const step = stepOf(log);
    if (!step) continue;
    const at = new Date(log.created_at);
    if (Number.isNaN(at.getTime())) continue;
    const label = dayLabel(at, now);
    let day = days[days.length - 1];
    if (!day || day.label !== label) {
      day = { label, steps: [] };
      days.push(day);
      last = null;
    }
    // The same step again (a page opened twice in a row): one row, counted. The newest time stays.
    if (last && last.text === step.text) {
      last.times += 1;
      continue;
    }
    last = { ...step, time: TIME.format(at).replace(/\s/g, " "), times: 1 };
    day.steps.push(last);
  }
  return days;
}

module.exports = { activityDays, stepOf };
