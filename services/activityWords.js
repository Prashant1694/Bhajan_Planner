// My activity in plain words (redesign R3.4): each step the activity log recorded for the signed-in person, named
// the way the app names its places now, with an icon and a colour; grouped by day in the app's time zone, and the
// same step repeated in a row folded into one ("3 times"). Background requests (the app's own data calls) are not
// steps and are left out. The words are the page's language (activity.* in locales/; a translator from
// services/i18n.js), English when none is given.
"use strict";

const { getLocalDateStr } = require("./helpers");
const i18n = require("./i18n");

// The places, by the page's address: [pattern, activity.place.<key>, icon].
const PLACES = [
  [/^\/$/, "home", "home"],
  [/^\/submit-form/, "mark", "mic"],
  [/^\/master-bank/, "songbook", "book"],
  [/^\/bhajan\//, "bhajan", "note"],
  [/^\/(plan-view|live)/, "plan", "plan"],
  [/^\/(my-hub|singer\/hub)/, "hub", "user"],
  [/^\/database/, "archives", "archive"],
  [/^\/bulletins/, "bulletins", "megaphone"],
  [/^\/my-reports/, "reports", "flag"],
  [/^\/notification-settings/, "reminders", "bell"],
  [/^\/about/, "about", "info"],
  [/^\/singer\/login/, "signin", "user"],
  [/^\/admin/, "admin", "shield"]
];

const english = () => i18n.translator(i18n.DEFAULT_LOCALE);

function placeOf(url, tr) {
  const hit = PLACES.find(([pattern]) => pattern.test(url));
  return hit ? { name: tr.t(`activity.place.${hit[1]}`), icon: hit[2] } : null;
}

// What came after `marker` in a recorded sentence, or "".
function after(text, marker) {
  const at = text.indexOf(marker);
  return at === -1 ? "" : text.slice(at + marker.length).trim();
}

// One recorded step: { icon, tone, text }, or null for one that is not shown. The log's own sentences are English
// (they are read here, not shown).
function stepOf(log, tr = english()) {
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
      let text = tr.t("activity.markedOne");
      if (title && title !== "Bhajan") text = deity ? tr.t("activity.markedFor", { title, deity: tr.deity(deity) }) : tr.t("activity.marked", { title });
      return { icon: "mic", tone: "sai", text };
    }
    case "WITHDRAW_BHAJAN": {
      // `<name> withdrew "<title>"` (release plan S7b)
      const open = details.indexOf('withdrew "');
      const close = details.lastIndexOf('"');
      const title = open !== -1 && close > open + 10 ? details.slice(open + 10, close) : "";
      return { icon: "x", tone: "other", text: title && title !== "Bhajan" ? tr.t("activity.withdrew", { title }) : tr.t("activity.withdrewOne") };
    }
    case "USER_LOGIN":
      return { icon: "user", tone: "shiva", text: tr.t("activity.signedIn") };
    case "USER_LOGOUT":
      return { icon: "logout", tone: "other", text: tr.t("activity.signedOut") };
    case "UPDATE_SONGBOOK":
      return { icon: "heart", tone: "devi", text: tr.t("activity.saved") };
    case "UPDATE_SCALE": {
      const pitch = after(details, "scale to ");
      return { icon: "tanpura", tone: "krishna", text: pitch && pitch !== "default" ? tr.t("activity.pitchSet", { pitch }) : tr.t("activity.pitchChanged") };
    }
    case "CHANGE_PIN":
      return { icon: "lock", tone: "ganesha", text: tr.t("activity.pin") };
    case "REPORT_SUBMITTED": {
      const code = (after(details, "Report ").split(" ")[0] || "").trim();
      return { icon: "flag", tone: "rama", text: code ? tr.t("activity.report", { code }) : tr.t("activity.reportOne") };
    }
    case "REORDER_SESSION":
      return { icon: "plan", tone: "other", text: tr.t("activity.reorder") };
    case "TOGGLE_LOCK":
      return { icon: "lock", tone: "other", text: tr.t("activity.lock") };
    case "MODIFY_MASTER_BANK":
      return { icon: "book", tone: "other", text: tr.t("activity.bank") };
    default:
      break;
  }
  if (action.startsWith("VIEW_")) {
    // The app's own data calls, and this page itself (opening it to read it is not news).
    if (url.startsWith("/api/") || url.startsWith("/my-activity")) return null;
    const place = placeOf(url, tr);
    return { icon: place ? place.icon : "file", tone: "other", text: place ? tr.t("activity.opened", { place: place.name }) : tr.t("activity.openedPage") };
  }
  if (url === "/api/singer/availability") return { icon: "calendar", tone: "sai", text: tr.t("activity.away") };
  const place = placeOf(url, tr);
  return { icon: "edit", tone: "other", text: place ? tr.t("activity.changeIn", { place: place.name }) : tr.t("activity.change") };
}

function dayLabel(date, now, tr) {
  const day = getLocalDateStr(date);
  if (day === getLocalDateStr(now)) return tr.t("activity.today");
  if (day === getLocalDateStr(new Date(now.getTime() - 86400000))) return tr.t("activity.yesterday");
  return tr.date(date, "weekdayDayMonth").replace(",", "");
}

/**
 * The log rows (newest first) as days: [{ label, steps: [{ icon, tone, text, time, times }] }], in the words of
 * `tr` (a translator; English when none is given).
 */
function activityDays(logs, now = new Date(), tr = english()) {
  const days = [];
  let last = null;
  for (const log of logs || []) {
    const step = stepOf(log, tr);
    if (!step) continue;
    const at = new Date(log.created_at);
    if (Number.isNaN(at.getTime())) continue;
    const label = dayLabel(at, now, tr);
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
    last = { ...step, time: tr.date(at, "time").replace(/\s/g, " "), times: 1 };
    day.steps.push(last);
  }
  return days;
}

module.exports = { activityDays, stepOf };
