// "Forgot your PIN? Ask for a new one" on the sign-in page (release plan S7c). The singer chooses their name and taps
// it: a ticket reaches the coordinators' Reports page (Signing in or reminders), who check it is them and give a
// setup code to make a new PIN (Singers, Setup code). Nothing about the PIN changes here. One request a day per name;
// the route is rate-limited per network (middleware/security.js pinResetAskLimit). The ticket carries the singer's id,
// so it shows in their own reports once they are signed in again.
"use strict";

const { Op } = require("sequelize");
const Singer = require("../models/Singer");
const BhajanReport = require("../models/BhajanReport");
const i18n = require("../services/i18n");
const { generateTicketCode } = require("./reportController");
const { resolveVisitorId } = require("../middleware/activityTracker");

const PAGE = "/singer/login (PIN reset)";
const DAY_MS = 24 * 60 * 60 * 1000;

exports.ask = async (req, res) => {
  const id = /^\d{1,10}$/.test(String((req.body && req.body.singer_id) || "")) ? Number(req.body.singer_id) : 0;
  try {
    const singer = id ? await Singer.findByPk(id, { attributes: ["id", "name"], raw: true }) : null;
    if (!singer) return res.status(400).json({ error: i18n.say(req, "srv.pinReset.noName") });

    const already = await BhajanReport.findOne({
      where: { singer_id: singer.id, page_context: PAGE, status: "pending", created_at: { [Op.gte]: new Date(Date.now() - DAY_MS) } },
      attributes: ["id"],
      raw: true
    });
    if (already) return res.json({ success: true, already: true, message: i18n.say(req, "srv.pinReset.already") });

    let code = generateTicketCode();
    for (let tries = 0; tries < 5 && (await BhajanReport.findOne({ where: { ticket_code: code }, attributes: ["id"], raw: true })); tries++) {
      code = generateTicketCode();
    }
    await BhajanReport.create({
      ticket_code: code,
      singer_id: singer.id,
      report_type: "general",
      bhajan_title: `PIN reset for ${singer.name}`.slice(0, 200),
      categories: JSON.stringify(["account_notif"]),
      description: `${singer.name} forgot their PIN and asked for a new one from the sign-in page. Check it is them, then give them a setup code (Singers, Setup code): they make a new PIN with it.`,
      page_context: PAGE,
      reporter_name: singer.name,
      visitor_id: resolveVisitorId(req, res) || null,
      status: "pending"
    });
    res.json({ success: true, message: i18n.say(req, "srv.pinReset.sent") });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] PIN reset request error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.pinReset.failed") });
  }
};
