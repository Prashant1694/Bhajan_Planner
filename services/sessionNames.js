// The app's names for its sessions, in English: the Thursday Session, a Special Session, a Festival Session, and a
// Bhajan Session for any other day (2026-12-08: one set of words everywhere, no "satsang", "bhajan programme" or
// "Thursday bhajans"). The pages' words in each language use the same names (locales/*.json: home.session.thursday,
// home.label.*, mark.session.*, plan.title.*).
"use strict";

const SESSION_NAMES = Object.freeze({
  any: "Bhajan Session",
  thursday: "Thursday Session",
  special: "Special Session",
  festival: "Festival Session"
});

function weekdayOf(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd))) return "";
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
}

/** A session's name: a day the coordinators made by its kind (perm: a SessionPermission row), else a Thursday's or
 *  any day's. */
function sessionName(ymd, perm) {
  if (perm) return perm.type === "festival" ? SESSION_NAMES.festival : SESSION_NAMES.special;
  return weekdayOf(ymd) === "Thursday" ? SESSION_NAMES.thursday : SESSION_NAMES.any;
}

/** The name with what tells it apart: "Special Session: Akhanda bhajan", "Thursday Session", "Bhajan Session (Sunday)". */
function sessionLabel(ymd, perm) {
  const name = sessionName(ymd, perm);
  if (perm && perm.description) return `${name}: ${perm.description}`;
  const weekday = weekdayOf(ymd);
  return name === SESSION_NAMES.thursday || !weekday ? name : `${name} (${weekday})`;
}

module.exports = { SESSION_NAMES, sessionName, sessionLabel };
