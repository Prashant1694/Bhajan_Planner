// Which pushes a phone gets (release plan S7a). A notification's type falls in one of five kinds; each phone keeps
// the kinds it turned off (push_subscriptions.muted, ",lineup,news,"), set on the Reminders page. The bell in the app
// still lists every notification: only the push to the phone is left out. A type in no kind (a reply to the singer's
// own report, a test, a coordinator's message to one singer, a session cancelled, moved or on again) always goes.
//
// A listener's phone (singer_id 0: a family member or listener who is not a singer, release plan S7a) gets no
// marking pushes and nothing personal; it starts with the news and the live sessions only.
"use strict";

const { Sequelize } = require("sequelize");

const KINDS = ["marking", "lineup", "mine", "live", "news"];

const TYPE_KIND = {
  marking_open: "marking",
  deadline_reminder: "marking",
  // A coordinator's reminder to one singer who has not marked yet (release plan S8a).
  marking_nudge: "marking",
  schedule_published: "lineup",
  sing_tonight: "mine",
  partner_bhajan: "mine",
  partner_withdrew: "mine",
  entry_changed: "mine",
  entry_removed: "mine",
  live_stream: "live",
  session_audio_published: "live",
  bulletin_published: "news",
  custom: "news"
};

// singer_id of a listener's phone: no singer (the column cannot be empty).
const LISTENER_ID = 0;
// Never pushed to a listener's phone, whatever it chooses.
const LISTENER_NEVER = ["marking", "mine"];
// A new listener's phone starts with these off as well.
const LISTENER_START = ["marking", "mine", "lineup"];

function kindOf(type) {
  return Object.prototype.hasOwnProperty.call(TYPE_KIND, type) ? TYPE_KIND[type] : null;
}

function isListener(sub) {
  return Boolean(sub) && Number(sub.singer_id) === LISTENER_ID;
}

/** The kinds a phone may choose from. */
function kindsFor(sub) {
  return isListener(sub) ? KINDS.filter((k) => !LISTENER_NEVER.includes(k)) : KINDS.slice();
}

/** The stored list (",lineup,news,") as an array of known kinds, in KINDS order. */
function parseMuted(stored) {
  const parts = String(stored || "")
    .split(",")
    .map((s) => s.trim());
  return KINDS.filter((k) => parts.includes(k));
}

/** An array of kinds as stored: known kinds only, in order, between commas; null when none. A listener's phone
 *  always keeps LISTENER_NEVER. */
function storeMuted(list, { listener = false } = {}) {
  const wanted = new Set(Array.isArray(list) ? list.map(String) : []);
  if (listener) for (const k of LISTENER_NEVER) wanted.add(k);
  const kept = KINDS.filter((k) => wanted.has(k));
  return kept.length ? `,${kept.join(",")},` : null;
}

/** `where` narrowed to the phones that did not turn `kind` off. */
function withoutMuted(where, kind) {
  if (!kind) return where;
  const { Op } = Sequelize;
  return { [Op.and]: [where || {}, { [Op.or]: [{ muted: null }, { muted: { [Op.notLike]: `%,${kind},%` } }] }] };
}

module.exports = {
  KINDS,
  TYPE_KIND,
  LISTENER_ID,
  LISTENER_NEVER,
  LISTENER_START,
  kindOf,
  isListener,
  kindsFor,
  parseMuted,
  storeMuted,
  withoutMuted
};
