// What a coordinator did to a marked bhajan (an entry), for the audit log and for the singers on it (release plan
// S3.7 and S3.8). A singer used to find out only by looking at the Live Plan; the audit log said nothing of entries.
"use strict";

const Singer = require("../models/Singer");
const { getLocalDateStr, normalizeName } = require("./helpers");

// The fields a coordinator changes in the entry editor, as the audit log names them.
const FIELDS = [
  ["session_date", "date"],
  ["singer_name", "singer"],
  ["partner_name", "partner"],
  ["title", "title"],
  ["deity", "deity"],
  ["scale", "scale"],
  ["speed", "tempo"],
  ["raga", "raag"]
];

const shown = (value) => {
  const text = String(value == null ? "" : value).trim();
  return text ? `"${text.slice(0, 80)}"` : "(none)";
};

/** "scale: "5P" -> "1.5"; date: ..." for the fields that differ; "" when none does. */
function describeChanges(before, after) {
  return FIELDS.filter(([field]) => String(before[field] == null ? "" : before[field]).trim() !== String(after[field] == null ? "" : after[field]).trim())
    .map(([field, label]) => `${label}: ${shown(before[field])} -> ${shown(after[field])}`)
    .join("; ");
}

/** One entry in a line: "Gajavadana" by Asha (partner Meena), Ganesha, 5P, 2026-12-10. */
function describeEntry(entry) {
  const partner = entry.partner_name ? ` (partner ${entry.partner_name})` : "";
  return [`${shown(entry.title)} by ${entry.singer_name || "?"}${partner}`, entry.deity, entry.scale, entry.session_date].filter(Boolean).join(", ");
}

// The roster singers named on any of the entries (lead or partner), each once.
async function singersOn(entries) {
  const names = new Set();
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.singer_name) names.add(normalizeName(entry.singer_name));
    if (entry.partner_name) names.add(normalizeName(entry.partner_name));
  }
  names.delete("");
  if (!names.size) return [];
  const roster = await Singer.findAll({ attributes: ["id", "name"], raw: true });
  return roster.filter((singer) => names.has(normalizeName(singer.name)));
}

/**
 * Tells the singers on an entry that a coordinator changed it ("changed", with the entry before and after) or took it
 * off the lineup ("removed"). Only for a session still to come; a failure is logged, never thrown.
 */
async function tellSingers(kind, before, after = null) {
  try {
    const entry = after || before;
    const today = getLocalDateStr();
    if (!entry || ![before && before.session_date, after && after.session_date].some((d) => d && d >= today)) return 0;
    const singers = await singersOn([before, after]);
    if (!singers.length) return 0;
    const notificationService = require("./notificationService");
    const notificationTexts = require("./notificationTexts");
    const [titleKey, bodyKey] =
      kind === "removed" ? ["srv.push.entryRemoved.title", "srv.push.entryRemoved.body"] : ["srv.push.entryChanged.title", "srv.push.entryChanged.body"];
    const texts = notificationTexts.inEveryLanguage((tr) => ({
      title: tr.t(titleKey),
      body: tr.t(bodyKey, { title: entry.title || "", day: notificationTexts.weekdayDayMonthOf(tr, entry.session_date) })
    }));
    const stamp = Date.now();
    for (const singer of singers) {
      await notificationService.createPersonalized({
        type: kind === "removed" ? "entry_removed" : "entry_changed",
        texts,
        link: `/plan-view?session_date=${encodeURIComponent(entry.session_date)}`,
        eventKey: `entry_${kind}:${entry.id || "x"}:${singer.id}:${stamp}`,
        singerId: singer.id
      });
    }
    return singers.length;
  } catch (err) {
    console.error(`[Entries] Could not tell the singers (${kind}):`, err && err.message);
    return 0;
  }
}

// The fields that matter to the singers: a change to only the raag's spelling is not worth a push.
function singersCare(before, after) {
  return ["session_date", "singer_name", "partner_name", "title", "deity", "scale", "speed"].some(
    (field) => String(before[field] == null ? "" : before[field]).trim() !== String(after[field] == null ? "" : after[field]).trim()
  );
}

module.exports = { describeChanges, describeEntry, tellSingers, singersCare, singersOn };
