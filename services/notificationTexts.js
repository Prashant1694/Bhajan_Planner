/**
 * A notification in each reader's language (multilingual module L8). The app's own notifications are written once
 * per language when they are made: the English stays in the row's `title` and `body` (the admin pages, old
 * readers, the backups), the Hindi and Gujarati go in its metadata (`texts: { hi: { title, body }, gu: {...} }`).
 * The bell and the notifications list show the reader's language; a push goes to each phone in its singer's
 * language. Notifications made before this, and the ones an admin types, have only their English and show it.
 *
 *   const texts = inEveryLanguage((tr) => ({ title: tr.t("srv.push.lineup.title"), body: tr.t(...) }));
 *   notificationService.createAndBroadcast({ type, link, eventKey, texts });
 */
"use strict";

const i18n = require("./i18n");

/** { en: { title, body }, hi: {...}, gu: {...} }: `make` is called with each language's translator. */
function inEveryLanguage(make) {
  const out = {};
  for (const lang of i18n.LOCALES) {
    const one = make(i18n.translator(lang)) || {};
    out[lang] = { title: String(one.title || ""), body: String(one.body || "") };
  }
  return out;
}

function metadataOf(notification) {
  const raw = notification && notification.metadata;
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A notification's title and body in `lang`: its own words there if it has them, else its English. */
function wordsIn(notification, lang) {
  const meta = metadataOf(notification);
  const own = meta && meta.texts && lang !== "en" ? meta.texts[lang] : null;
  return {
    title: (own && own.title) || (notification && notification.title) || "",
    body: (own && own.body) || (notification && notification.body) || ""
  };
}

/** The metadata without the other languages' words (what a reader's page needs). */
function withoutTexts(meta) {
  if (!meta || typeof meta !== "object" || !meta.texts) return meta;
  const { texts: _texts, ...rest } = meta;
  return rest;
}

// ---- Days ("YYYY-MM-DD") as the notifications say them. The English keeps the words it always had. A day that
// cannot be read is said as it was given.

const IST = "Asia/Kolkata";
const at = (ymd) => new Date(`${ymd}T12:00:00+05:30`);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function said(ymd, english, other) {
  return (tr) => {
    if (!DAY.test(String(ymd)) || Number.isNaN(at(ymd).getTime())) return String(ymd);
    try {
      return tr.lang === "en" ? english(at(ymd)) : other(tr);
    } catch {
      return String(ymd);
    }
  };
}

/** "Thursday" / "गुरुवार" / "ગુરુવાર". */
function weekdayOf(tr, ymd) {
  return said(ymd, (d) => d.toLocaleDateString("en-US", { weekday: "long", timeZone: IST }), (t) => t.date(ymd, "weekday"))(tr);
}

/** "10 December" / "10 दिसंबर". */
function dayMonthOf(tr, ymd) {
  return said(ymd, (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: IST }), (t) => t.date(ymd, "dayMonth"))(tr);
}

/** "Thursday, 10 December" in each language. */
function weekdayDayMonthOf(tr, ymd) {
  return said(ymd, () => `${weekdayOf(tr, ymd)}, ${dayMonthOf(tr, ymd)}`, (t) => t.date(ymd, "weekdayDayMonth"))(tr);
}

/** "Dec 10, 2026" (the recordings' English) / "10 दिसंबर 2026". */
function fullDateOf(tr, ymd) {
  return said(ymd, (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: IST }), (t) => t.date(ymd, "full"))(tr);
}

module.exports = { inEveryLanguage, wordsIn, withoutTexts, metadataOf, weekdayOf, dayMonthOf, weekdayDayMonthOf, fullDateOf };
