// Merging two singers (release plan S8c): the same person in the list twice ("Sita Patel" and "Sitaben"), or a name
// sung in the history that is a listed singer's. The singer kept keeps their name, PIN and settings; everything the
// other had becomes theirs:
// - the history: the bhajans they sang or sang as the partner (a bhajan the two sang together keeps one name) and the
//   recordings' markers;
// - their songbook (what the kept singer had not saved already), their phones, their tickets, the notifications
//   meant for them, an admin account linked to them;
// - their away days, and what the kept singer has not set: the voice, the pitch, the language, a PIN, being active.
// The other name then leaves the list. One transaction: all of it, or none.
"use strict";

const { Op } = require("sequelize");
const sequelize = require("../config/database");
const Singer = require("../models/Singer");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const SingerBookmark = require("../models/SingerBookmark");
const PushSubscription = require("../models/PushSubscription");
const BhajanReport = require("../models/BhajanReport");
const Notification = require("../models/Notification");
const AdminUser = require("../models/AdminUser");
const { normalizeName } = require("./helpers");
const { isInactive } = require("./notMarked");

// Rows whose column holds this name, ignoring case and surrounding spaces (as the Singers page matches them).
function sameNameIn(column, name) {
  return sequelize.where(sequelize.fn("lower", sequelize.fn("trim", sequelize.col(column))), String(name).trim().toLowerCase());
}

function awayDays(stored) {
  try {
    const list = JSON.parse(stored || "[]");
    return Array.isArray(list) ? list.filter((d) => typeof d === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Merges a listed singer (fromId) or a name from the history (fromName) into the singer intoId.
 * Returns { error } or { from, into, moved: { entries, partnered, markers, songbook, phones } }.
 */
async function mergeSingers({ fromId = null, fromName = "", intoId }) {
  return sequelize.transaction(async (transaction) => {
    const into = await Singer.scope("withSecrets").findByPk(Number(intoId), { transaction });
    if (!into) return { error: "The singer to keep is not in the list." };
    let from = null;
    if (Number(fromId) > 0) {
      from = await Singer.scope("withSecrets").findByPk(Number(fromId), { transaction });
      if (!from) return { error: "The singer to merge is not in the list." };
    } else {
      const name = String(fromName || "").trim();
      if (!name) return { error: "Choose the name to merge." };
      // A name that is in the list is merged as that singer.
      from = await Singer.scope("withSecrets").findOne({ where: sameNameIn("name", name), transaction });
      if (!from) from = { id: null, name };
    }
    if ((from.id && from.id === into.id) || normalizeName(from.name) === normalizeName(into.name)) {
      return { error: "Choose two different singers." };
    }

    const moved = { entries: 0, partnered: 0, markers: 0, songbook: 0, phones: 0 };
    [moved.entries] = await BhajanSubmission.update({ singer_name: into.name }, { where: sameNameIn("singer_name", from.name), transaction });
    [moved.partnered] = await BhajanSubmission.update({ partner_name: into.name }, { where: sameNameIn("partner_name", from.name), transaction });
    // A bhajan the two sang together is now theirs alone.
    await BhajanSubmission.update(
      { partner_name: null },
      { where: { [Op.and]: [sameNameIn("singer_name", into.name), sameNameIn("partner_name", into.name)] }, transaction }
    );
    [moved.markers] = await SessionAudioTimestamp.update({ singer_name: into.name }, { where: sameNameIn("singer_name", from.name), transaction });

    if (from.id) {
      const kept = new Set(
        (await SingerBookmark.findAll({ where: { singer_id: into.id }, attributes: ["master_id"], raw: true, transaction })).map((b) => Number(b.master_id))
      );
      for (const bookmark of await SingerBookmark.findAll({ where: { singer_id: from.id }, transaction })) {
        if (kept.has(Number(bookmark.master_id))) await bookmark.destroy({ transaction });
        else {
          await bookmark.update({ singer_id: into.id }, { transaction });
          moved.songbook++;
        }
      }
      [moved.phones] = await PushSubscription.update({ singer_id: into.id }, { where: { singer_id: from.id }, transaction });
      await BhajanReport.update({ singer_id: into.id }, { where: { singer_id: from.id }, transaction });
      await Notification.update({ target_singer_id: into.id }, { where: { target_singer_id: from.id }, transaction });
      await AdminUser.update({ singer_id: into.id }, { where: { singer_id: from.id }, transaction });

      const fill = {};
      const away = [...new Set([...awayDays(into.unavailable_dates), ...awayDays(from.unavailable_dates)])].sort();
      if (away.length) fill.unavailable_dates = JSON.stringify(away);
      for (const key of ["gender", "preferred_scale", "preferred_language"]) {
        if (!into[key] && from[key]) fill[key] = from[key];
      }
      // The kept singer had no PIN: the one the other made goes on working.
      if (!into.pin && from.pin) {
        fill.pin = from.pin;
        fill.pin_set_at = from.pin_set_at;
      }
      if (isInactive(into) && !isInactive(from)) fill.is_active = true;
      if (Object.keys(fill).length) await into.update(fill, { transaction });
      await from.destroy({ transaction });
    }
    return { from: from.name, fromId: from.id, into: into.name, intoId: into.id, moved };
  });
}

module.exports = { mergeSingers };
