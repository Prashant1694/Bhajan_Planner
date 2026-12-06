// A singer's own bhajan while marking is open (release plan S7b, question 3): the singer who marked it may withdraw
// it, or change it for another (Mark with ?replace=<id>: the new bhajan takes its place in one step), until marking
// closes (11:59 PM the night before) and while the coordinators have not locked the session. Only the singer who
// marked it: a partner asks them or the coordinators. After that, the coordinators change the lineup.
"use strict";

const SessionMeta = require("../models/SessionMeta");
const { getLocalDateStr, normalizeName } = require("./helpers");
const { sessionTimes } = require("./sessionTimes");

/**
 * Whether `singer` may withdraw or change `entry` now: { ok: true } or { ok: false, reason } with reason "notYours",
 * "closed" or "locked". `locked`: whether the session is locked, when the caller knows it (else it is looked up).
 */
async function mayChange(entry, singer, { now = new Date(), locked } = {}) {
  if (!entry || !singer || !singer.name || normalizeName(entry.singer_name) !== normalizeName(singer.name)) {
    return { ok: false, reason: "notYours" };
  }
  const date = String(entry.session_date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date <= getLocalDateStr(now) || now >= sessionTimes(date).closesAt) {
    return { ok: false, reason: "closed" };
  }
  const isLocked = locked !== undefined ? Boolean(locked) : Boolean((await SessionMeta.findByPk(date, { raw: true }))?.is_locked);
  return isLocked ? { ok: false, reason: "locked" } : { ok: true };
}

/** The ids of `entries` the singer may change now (one look-up of the locked sessions for all of them). */
async function changeableIds(entries, singer, now = new Date()) {
  const list = (entries || []).filter(Boolean);
  if (!list.length || !singer) return new Set();
  const dates = [...new Set(list.map((e) => e.session_date))];
  const locked = new Set(
    (await SessionMeta.findAll({ where: { session_date: dates, is_locked: true }, attributes: ["session_date"], raw: true })).map((r) => r.session_date)
  );
  const ids = new Set();
  for (const entry of list) {
    if ((await mayChange(entry, singer, { now, locked: locked.has(entry.session_date) })).ok) ids.add(Number(entry.id));
  }
  return ids;
}

/**
 * Tells the partner of a bhajan taken off the lineup by its singer (withdrawn, or changed for one without them), when
 * the partner is on the roster: a push of their own, in their language. Never throws.
 */
async function tellPartnerWithdrawn(entry, byName, { stillPartner = null } = {}) {
  try {
    const partner = String((entry && entry.partner_name) || "").trim();
    if (!partner || normalizeName(partner) === normalizeName(byName)) return false;
    if (stillPartner && normalizeName(stillPartner) === normalizeName(partner)) return false;
    const Singer = require("../models/Singer");
    const roster = await Singer.findAll({ attributes: ["id", "name"], raw: true });
    const found = roster.find((s) => normalizeName(s.name) === normalizeName(partner));
    if (!found) return false;
    const notificationService = require("./notificationService");
    const notificationTexts = require("./notificationTexts");
    await notificationService.createPersonalized({
      type: "partner_withdrew",
      texts: notificationTexts.inEveryLanguage((tr) => ({
        title: tr.t("srv.push.partnerWithdrew.title"),
        body: tr.t("srv.push.partnerWithdrew.body", {
          name: byName,
          title: entry.title || "",
          day: notificationTexts.weekdayDayMonthOf(tr, entry.session_date)
        })
      })),
      link: `/plan-view?session_date=${encodeURIComponent(entry.session_date)}`,
      eventKey: `partner_withdrew:${entry.id}:${found.id}`,
      singerId: found.id
    });
    return true;
  } catch (err) {
    console.error("[Mine] Could not tell the partner:", err && err.message);
    return false;
  }
}

module.exports = { mayChange, changeableIds, tellPartnerWithdrawn };
