// "Not marked yet" on the session console (release plan S8a). While a session's marking is open, the singers who
// could mark a bhajan for it and have not: active, with no bhajan that day (as the singer or the partner), and not
// away that day. The regulars (who sang in the REGULAR_DAYS before it) come first. Each says whether a reminder
// reaches a phone of theirs. The coordinators tick who to remind: each gets one push of their own (and a line in
// their bell), at most once a day.
"use strict";

const { Op } = require("sequelize");
const Singer = require("../models/Singer");
const BhajanSubmission = require("../models/BhajanSubmission");
const PushSubscription = require("../models/PushSubscription");
const SessionPermission = require("../models/SessionPermission");
const SessionMeta = require("../models/SessionMeta");
const { normalizeName, getLocalDateStr } = require("./helpers");
const { sessionTimes, addDays } = require("./sessionTimes");
const pushKinds = require("./pushKinds");

const REGULAR_DAYS = 120;

/** A singer marked as not singing these days (Singer.is_active, as the database gives it back). */
function isInactive(singer) {
  const value = singer ? singer.is_active : undefined;
  return value === false || value === 0 || value === "0";
}

function isAway(singer, date) {
  try {
    const away = JSON.parse(singer.unavailable_dates || "[]");
    return Array.isArray(away) && away.includes(date);
  } catch {
    return false;
  }
}

/** Whether singers can mark a bhajan for this date now: a session that day, not locked, between marking's
 *  opening and its close (the rule of the sidebar's card and the console's banner, services/nextSession.js). */
async function markingIsOpen(date, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return false;
  const special = await SessionPermission.findOne({ where: { date }, raw: true });
  const isThursday = new Date(`${date}T12:00:00+05:30`).getUTCDay() === 4;
  if (!special && !isThursday) return false;
  const meta = await SessionMeta.findByPk(date, { raw: true });
  if (meta && meta.cancelled_at) return false;
  const times = sessionTimes(date, { special: Boolean(special), description: special ? special.description || "" : "" });
  const { stateOf } = require("./nextSession");
  return stateOf(date, times, now, getLocalDateStr(now), Boolean(meta && meta.is_locked)) === "open";
}

async function notMarkedFor(date) {
  const [entries, singers, recent] = await Promise.all([
    BhajanSubmission.findAll({ where: { session_date: date }, attributes: ["singer_name", "partner_name"], raw: true }),
    Singer.findAll({ attributes: ["id", "name", "gender", "unavailable_dates", "is_active"], order: [["name", "ASC"]], raw: true }),
    BhajanSubmission.findAll({
      where: { session_date: { [Op.gte]: addDays(date, -REGULAR_DAYS), [Op.lt]: date } },
      attributes: ["singer_name", "partner_name", "session_date"],
      raw: true
    })
  ]);
  const marked = new Set();
  for (const entry of entries) {
    if (entry.singer_name) marked.add(normalizeName(entry.singer_name));
    if (entry.partner_name) marked.add(normalizeName(entry.partner_name));
  }
  const lastSang = new Map();
  for (const entry of recent) {
    for (const name of [entry.singer_name, entry.partner_name]) {
      if (!name) continue;
      const key = normalizeName(name);
      if (!lastSang.has(key) || lastSang.get(key) < entry.session_date) lastSang.set(key, String(entry.session_date));
    }
  }

  let away = 0;
  let inactive = 0;
  const open = [];
  for (const singer of singers) {
    if (marked.has(normalizeName(singer.name))) continue;
    if (isInactive(singer)) inactive++;
    else if (isAway(singer, date)) away++;
    else open.push(singer);
  }

  // A reminder reaches a phone of theirs with push on that did not turn the marking reminders off (S7a).
  const phones = open.length
    ? await PushSubscription.findAll({
        where: pushKinds.withoutMuted({ singer_id: open.map((s) => s.id), enabled: true }, "marking"),
        attributes: ["singer_id"],
        raw: true
      })
    : [];
  const reached = new Set(phones.map((p) => Number(p.singer_id)));
  const people = open.map((singer) => {
    const last = lastSang.get(normalizeName(singer.name)) || null;
    return { id: singer.id, name: singer.name, lastSang: last, regular: Boolean(last), phone: reached.has(Number(singer.id)) };
  });
  return {
    regulars: people.filter((p) => p.regular),
    others: people.filter((p) => !p.regular),
    away,
    inactive,
    regularDays: REGULAR_DAYS
  };
}

/** Reminds the chosen singers who have still not marked: one push each, in their language, once a day. A singer
 *  who marked in the meantime, or is away or inactive, is left out. */
async function remindNotMarked(date, ids, now = new Date()) {
  const notificationService = require("./notificationService");
  const notificationTexts = require("./notificationTexts");
  const wanted = new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter((n) => n > 0));
  const { regulars, others } = await notMarkedFor(date);
  const chosen = [...regulars, ...others].filter((p) => wanted.has(Number(p.id)));
  const today = getLocalDateStr(now);
  const { closesAt } = sessionTimes(date);
  const ttlSeconds = Math.max(60, Math.floor((closesAt - now) / 1000));
  const result = { sent: [], already: [], noPhone: [], skipped: wanted.size - chosen.length };
  for (const person of chosen) {
    const texts = notificationTexts.inEveryLanguage((tr) => ({
      title: tr.t("srv.push.nudge.title", { weekday: notificationTexts.weekdayOf(tr, date) }),
      body: tr.t("srv.push.nudge.body", {
        name: person.name,
        weekday: notificationTexts.weekdayOf(tr, date),
        date: notificationTexts.dayMonthOf(tr, date),
        closes: notificationTexts.weekdayOf(tr, addDays(date, -1))
      })
    }));
    const outcome = await notificationService.createPersonalized({
      type: "marking_nudge",
      texts,
      link: `/session-link?session_date=${date}`,
      eventKey: `marking_nudge:${date}:${person.id}:${today}`,
      singerId: person.id,
      ttlSeconds
    });
    if (!outcome.created) result.already.push(person.name);
    else {
      result.sent.push(person.name);
      if (!person.phone) result.noPhone.push(person.name);
    }
  }
  return result;
}

module.exports = { REGULAR_DAYS, isInactive, markingIsOpen, notMarkedFor, remindNotMarked };
