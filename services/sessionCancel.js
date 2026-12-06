// Cancelling or moving a session (release plan S8d). The coordinators cancel a session from its console, with a
// reason the singers read as written, or move it to another day:
// - Cancelled: its bhajans are put aside (kept with the session, in session_meta.cancelled_entries) and come back if
//   the session is restored. Mark does not offer it, no marking reminder goes for it, Home says there is no session
//   that day, and every phone is told.
// - Moved: its bhajans move to the new day, which becomes a special session (unless it is a Thursday or one already),
//   starting at the same time; the old day is cancelled with "moved to …", and every phone is told.
// - Restored: the session is on again, its bhajans put back (a moved session's bhajans stay on the new day).
"use strict";

const { Op } = require("sequelize");
const sequelize = require("../config/database");
const SessionMeta = require("../models/SessionMeta");
const SessionPermission = require("../models/SessionPermission");
const BhajanSubmission = require("../models/BhajanSubmission");
const { getLocalDateStr } = require("./helpers");
const { sessionTimes, addDays } = require("./sessionTimes");

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const NOTE_MAX = 200;

const isThursday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay() === 4;

function cleanNote(note) {
  return String(note || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NOTE_MAX);
}

/** The cancelled sessions among these dates: Map date -> { note, movedTo, at, kept }. */
async function cancelledAmong(dates) {
  const list = (dates || []).filter((d) => DAY.test(String(d)));
  if (!list.length) return new Map();
  const rows = await SessionMeta.findAll({ where: { session_date: list, cancelled_at: { [Op.ne]: null } }, raw: true });
  return new Map(rows.map((row) => [String(row.session_date), describe(row)]));
}

function describe(row) {
  let kept = 0;
  try {
    const stash = JSON.parse(row.cancelled_entries || "[]");
    kept = Array.isArray(stash) ? stash.length : 0;
  } catch {
    kept = 0;
  }
  return { note: row.cancel_note || "", movedTo: row.moved_to ? String(row.moved_to) : "", at: row.cancelled_at, kept };
}

/** This session's cancellation, or null. */
async function cancellationOf(date) {
  if (!DAY.test(String(date || ""))) return null;
  const row = await SessionMeta.findByPk(date, { raw: true });
  return row && row.cancelled_at ? describe(row) : null;
}

function forgetCaches() {
  try {
    require("./nextSession").forgetNextSession();
    require("./helpers").invalidateMissingCount();
  } catch (_) {}
}

/** Cancels the session on `date` (today or later), or moves it to `moveTo`. Returns { error } or what was done. */
async function cancelSession(date, { note = "", moveTo = "" } = {}, now = new Date()) {
  const today = getLocalDateStr(now);
  if (!DAY.test(String(date || ""))) return { error: "Choose a session." };
  if (date < today) return { error: "A past session cannot be cancelled." };
  const why = cleanNote(note);
  const to = String(moveTo || "").trim();
  if (to) {
    if (!DAY.test(to)) return { error: "Choose the day to move it to." };
    if (to <= today) return { error: "Move it to a day after today." };
    if (to === date) return { error: "Choose another day to move it to." };
  }

  const result = await sequelize.transaction(async (transaction) => {
    const meta = await SessionMeta.findByPk(date, { transaction });
    if (meta && meta.cancelled_at) return { error: "This session is cancelled already." };
    const entries = await BhajanSubmission.findAll({ where: { session_date: date }, transaction, raw: true });
    const perm = await SessionPermission.findByPk(date, { transaction, raw: true });
    let created = false;
    if (to) {
      const target = await SessionMeta.findByPk(to, { transaction, raw: true });
      if (target && target.cancelled_at) return { error: "That day's session is cancelled: restore it first, or choose another day." };
      if (await BhajanSubmission.count({ where: { session_date: to }, transaction })) {
        return { error: "That day has bhajans marked already: choose another day." };
      }
      // The new day is a session: a Thursday is one, else it becomes a special session starting at the same time.
      if (!isThursday(to) && !(await SessionPermission.findByPk(to, { transaction }))) {
        const times = sessionTimes(date, { special: Boolean(perm), description: perm ? perm.description || "" : "" });
        const at = times.startsAt
          ? times.startsAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }).toLowerCase()
          : "";
        const from = new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
        const description = `${perm && perm.description ? `${perm.description}, moved` : "Moved"} from ${from}${at ? `, ${at}` : ""}`.slice(0, 250);
        await SessionPermission.create({ date: to, type: perm && perm.type === "festival" ? "festival" : "special", description }, { transaction });
        created = true;
      }
      await BhajanSubmission.update({ session_date: to }, { where: { session_date: date }, transaction });
    } else if (entries.length) {
      await BhajanSubmission.destroy({ where: { session_date: date }, transaction });
    }
    const fields = {
      cancelled_at: now,
      cancel_note: why || null,
      moved_to: to || null,
      cancelled_entries: !to && entries.length ? JSON.stringify(entries) : null
    };
    if (meta) await meta.update(fields, { transaction });
    else await SessionMeta.create({ session_date: date, is_locked: false, ...fields }, { transaction });
    return { date, note: why, movedTo: to, entries: entries.length, createdSession: created, at: now };
  });
  if (!result.error) forgetCaches();
  return result;
}

/** The session is on again: its bhajans put aside come back (any whose place was taken meanwhile stays aside). */
async function restoreSession(date) {
  const result = await sequelize.transaction(async (transaction) => {
    const meta = await SessionMeta.findByPk(date, { transaction });
    if (!meta || !meta.cancelled_at) return { error: "This session is not cancelled." };
    let stash = [];
    try {
      stash = JSON.parse(meta.cancelled_entries || "[]");
    } catch {
      stash = [];
    }
    let back = 0;
    for (const entry of Array.isArray(stash) ? stash : []) {
      if (entry.id && (await BhajanSubmission.findByPk(entry.id, { transaction }))) continue;
      await BhajanSubmission.create({ ...entry, session_date: date }, { transaction });
      back++;
    }
    const movedTo = meta.moved_to ? String(meta.moved_to) : "";
    await meta.update({ cancelled_at: null, cancel_note: null, moved_to: null, cancelled_entries: null }, { transaction });
    return { date, back, movedTo };
  });
  if (!result.error) forgetCaches();
  return result;
}

/** Tells every phone (and the bell): cancelled, moved, or on again. In each phone's language; the reason as typed. */
async function tellEveryone(kind, date, { note = "", movedTo = "", at = new Date() } = {}) {
  const notificationService = require("./notificationService");
  const notificationTexts = require("./notificationTexts");
  const words = {
    cancelled: ["srv.push.cancelled.title", "srv.push.cancelled.body"],
    moved: ["srv.push.moved.title", "srv.push.moved.body"],
    restored: ["srv.push.restored.title", "srv.push.restored.body"]
  }[kind];
  if (!words) return null;
  const texts = notificationTexts.inEveryLanguage((tr) => {
    const params = {
      weekday: notificationTexts.weekdayOf(tr, date),
      date: notificationTexts.dayMonthOf(tr, date),
      to: movedTo ? notificationTexts.weekdayDayMonthOf(tr, movedTo) : ""
    };
    const body = tr.t(words[1], params);
    return { title: tr.t(words[0], params), body: note ? `${body} ${note}` : body };
  });
  const stamp = new Date(at).getTime() || Date.now();
  return notificationService.createAndBroadcast({
    type: `session_${kind}`,
    texts,
    link: kind === "moved" ? `/plan-view?session_date=${movedTo}` : kind === "restored" ? `/session-link?session_date=${date}` : "/",
    eventKey: `session_${kind}:${date}:${stamp}`,
    // Worth having until the day is over.
    ttlSeconds: Math.max(3600, Math.floor((new Date(`${addDays(movedTo || date, 1)}T00:00:00+05:30`) - Date.now()) / 1000))
  });
}

module.exports = { NOTE_MAX, cancelledAmong, cancellationOf, cancelSession, restoreSession, tellEveryone };
