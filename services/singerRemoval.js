// Deleting a singer removes what the app keeps about them (release plan S9; the privacy notice, views/privacy.ejs,
// says so): their entry and PIN, My Hub's bhajans, their phones (and what those phones read), their visits and
// "who is online" rows, the reports and PIN requests they sent, and the notifications meant for them alone. An admin
// account linked to them stays, unlinked. Their bhajans in the lineups stay as the group's history under their name,
// unless the coordinator asks for "A former singer" there and in the recordings' markers instead. One transaction.
"use strict";

const { Op } = require("sequelize");
const sequelize = require("../config/database");
const Singer = require("../models/Singer");
const SingerBookmark = require("../models/SingerBookmark");
const PushSubscription = require("../models/PushSubscription");
const BhajanReport = require("../models/BhajanReport");
const Notification = require("../models/Notification");
const NotificationRead = require("../models/NotificationRead");
const ActivityLog = require("../models/ActivityLog");
const UserPresence = require("../models/UserPresence");
const AdminUser = require("../models/AdminUser");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");

const FORMER_SINGER = "A former singer";

// The same name in any case, as the merge matches it (services/singerMerge.js).
function sameName(column, name) {
  return sequelize.where(sequelize.fn("lower", sequelize.fn("trim", sequelize.col(column))), String(name).trim().toLowerCase());
}

/**
 * removeSinger({ id, anonymise }) -> { name, removed: { bookmarks, phones, reads, visits, presence, reports,
 * notifications }, renamed: { entries, partnered, markers } } or null when there is no such singer.
 */
async function removeSinger({ id, anonymise = false }) {
  const singerId = Number(id);
  if (!singerId) return null;
  return sequelize.transaction(async (transaction) => {
    const singer = await Singer.findByPk(singerId, { transaction });
    if (!singer) return null;
    const name = singer.name;
    const removed = {};
    const renamed = { entries: 0, partnered: 0, markers: 0 };

    removed.bookmarks = await SingerBookmark.destroy({ where: { singer_id: singerId }, transaction });

    const phones = await PushSubscription.findAll({ where: { singer_id: singerId }, attributes: ["id", "device_id"], transaction });
    const devices = phones.map((p) => p.device_id).filter(Boolean);
    removed.reads = devices.length ? await NotificationRead.destroy({ where: { device_id: devices }, transaction }) : 0;
    removed.phones = await PushSubscription.destroy({ where: { singer_id: singerId }, transaction });

    // Visits are kept under the name a signed-in singer has (middleware/activityTracker.js); an admin's never are theirs.
    const notAdmin = { [Op.or]: [{ user_type: { [Op.notIn]: ["admin", "super_admin"] } }, { user_type: null }] };
    removed.visits = await ActivityLog.destroy({ where: { [Op.and]: [sameName("username", name), notAdmin] }, transaction });
    removed.presence = await UserPresence.destroy({ where: { [Op.and]: [sameName("username", name), notAdmin] }, transaction });

    removed.reports = await BhajanReport.destroy({ where: { singer_id: singerId }, transaction });
    // Their own notifications, with any phone's "read" of them first (as deleting one in Admin does).
    const own = await Notification.findAll({ where: { target_singer_id: singerId }, attributes: ["id"], transaction });
    const ownIds = own.map((n) => n.id);
    if (ownIds.length) removed.reads += await NotificationRead.destroy({ where: { notification_id: ownIds }, transaction });
    removed.notifications = ownIds.length ? await Notification.destroy({ where: { id: ownIds }, transaction }) : 0;
    await AdminUser.update({ singer_id: null }, { where: { singer_id: singerId }, transaction });

    if (anonymise) {
      [renamed.entries] = await BhajanSubmission.update({ singer_name: FORMER_SINGER }, { where: sameName("singer_name", name), transaction });
      [renamed.partnered] = await BhajanSubmission.update({ partner_name: FORMER_SINGER }, { where: sameName("partner_name", name), transaction });
      [renamed.markers] = await SessionAudioTimestamp.update({ singer_name: FORMER_SINGER }, { where: sameName("singer_name", name), transaction });
    }

    await singer.destroy({ transaction });
    return { name, removed, renamed };
  });
}

module.exports = { FORMER_SINGER, removeSinger };
