// A singer's own bhajan (release plan S7b, question 3): withdrawing it while marking is open. Changing it for another
// goes through Mark (/submit-form?replace=<id>, plannerController.submitForm). The rules are services/myEntries.js.
"use strict";

const BhajanSubmission = require("../models/BhajanSubmission");
const i18n = require("../services/i18n");
const { mayChange, tellPartnerWithdrawn } = require("../services/myEntries");
const { invalidateMissingCount } = require("../services/helpers");

const REFUSED = { notYours: [403, "srv.mine.notYours"], closed: [409, "srv.mine.closed"], locked: [409, "srv.mine.locked"] };

exports.withdraw = async (req, res) => {
  const singer = req.session && req.session.singer;
  if (!singer || !singer.id) return res.status(401).json({ error: i18n.say(req, "srv.mine.signIn") });
  const id = /^\d{1,10}$/.test(String(req.params.id)) ? Number(req.params.id) : 0;
  try {
    const entry = id ? await BhajanSubmission.findByPk(id) : null;
    if (!entry) return res.status(404).json({ error: i18n.say(req, "srv.mine.gone") });
    const may = await mayChange(entry, singer);
    if (!may.ok) {
      const [status, key] = REFUSED[may.reason];
      return res.status(status).json({ error: i18n.say(req, key) });
    }
    const before = entry.get({ plain: true });
    await entry.destroy();
    invalidateMissingCount();
    await tellPartnerWithdrawn(before, singer.name);
    res.json({ success: true });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] withdraw error:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.mine.failed") });
  }
};
