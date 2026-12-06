const { Sequelize } = require("sequelize");
const i18n = require("../services/i18n");
const BhajanSubmission = require("../models/BhajanSubmission");
const DeityRule = require("../models/DeityRule");
const UserPresence = require("../models/UserPresence");
const { getSectionName, resolveVisitorId, notePresence, forgetPresence } = require("../middleware/activityTracker");
const {
  getMasterCatalog,
  getSingersCatalog,
  findMasterByTitle
} = require("../services/catalogCache");

// Matches the submissions of one bhajan: by its catalogue id when the title is in the Master
// Bank (so sessions from before a title correction still count), and always by title.
async function sameBhajanCondition(title) {
  const titleMatch = { title: { [Sequelize.Op.like]: title } };
  const master = findMasterByTitle(await getMasterCatalog(), title);
  return master ? { [Sequelize.Op.or]: [titleMatch, { master_id: master.id }] } : titleMatch;
}

const {
  DEITY_ALIASES,
  DEITY_TITLE_MATCHERS
} = require("../config/constants");
const { restedAmong } = require("../services/restedBhajans");

exports.getMasterBhajans = async (req, res) => {
  try {
    const deity = req.params.deity;
    const aliases = DEITY_ALIASES[deity] || [deity];
    const titleMatcher = DEITY_TITLE_MATCHERS[deity];
    const lowerAliases = aliases.map((a) => a.toLowerCase().trim());

    const catalog = await getMasterCatalog();

    // Filter directly in memory (< 0.4ms vs full SQLite LIKE scan)
    const relevantBhajans = catalog.lightRows.filter((bhajan) => {
      const bDeityTokens = (bhajan.deity || "")
        .split(/[,;&/]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const hasDeity = bDeityTokens.some((d) => {
        if (lowerAliases.includes(d)) return true;
        if (lowerAliases.some((la) => d.includes(la) || la.includes(d))) return true;
        const tokenAliases = (DEITY_ALIASES[d] || []).map((x) => x.toLowerCase());
        return tokenAliases.some((ta) => lowerAliases.includes(ta));
      });
      return hasDeity || Boolean(titleMatcher && titleMatcher.test(bhajan.title));
    });

    // The ones not sung here for a while carry the last day they were (release plan S7b: Mark offers them after the
    // singer's own). Copies: the catalogue's rows are shared.
    let rested = {};
    try {
      rested = await restedAmong(relevantBhajans);
    } catch (err) {
      console.error(`[Req ${req.id || ""}] Could not work out the rested bhajans:`, err && err.message);
    }
    res.json(relevantBhajans.map((row) => (rested[row.id] ? { ...row, rested: rested[row.id] } : row)));
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to get master bhajans:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.api.bhajansFailed") });
  }
};

exports.getBhajanLyrics = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || Number.isNaN(id)) {
      return res.status(400).json({ error: i18n.say(req, "srv.api.badBhajan") });
    }
    const catalog = await getMasterCatalog();
    const item = catalog.fullById.get(id);
    if (!item || !item.is_active) {
      return res.status(404).json({ error: i18n.say(req, "srv.api.badBhajan") });
    }
    res.set("Cache-Control", "public, max-age=300");
    return res.json({
      id: item.id,
      title: item.title,
      deity: item.deity,
      raga: item.raga,
      raga_notes: item.raga_notes,
      tempo: item.tempo,
      level: item.level,
      shruti: item.shruti,
      shruti_female: item.shruti_female,
      language: item.language,
      sheet_filename: item.sheet_filename,
      lyrics: item.lyrics || "",
      // in Devanagari, for the Songbook's editor (multilingual module L9)
      deva: require("../services/devanagariWords").editorView(item)
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to get bhajan lyrics:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.api.lyricsFailed") });
  }
};

exports.checkCooldown = async (req, res) => {
  try {
    const { title, session_date: sessionDate } = req.query;
    if (!title) return res.json(null);

    // The days the Rules page sets (30 unless changed; release plan S3.6), in India, up to today: the UTC date was
    // used, and an upcoming session counted as "sung recently" (audit P6.5).
    const { getLocalDateStr } = require("../services/helpers");
    const { recentlySungDays } = require("../services/appSettings");
    const todayStr = getLocalDateStr(new Date());
    const [y, m, d] = todayStr.split("-").map(Number);
    const sinceStr = getLocalDateStr(new Date(y, m - 1, d - (await recentlySungDays()), 12));

    const sameBhajan = await sameBhajanCondition(title);

    // The session being marked first (redesign R2.3): someone has it there already, or "nobody else has marked it".
    if (typeof sessionDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
      const sameSession = await BhajanSubmission.findOne({
        where: { [Sequelize.Op.and]: [sameBhajan, { session_date: sessionDate }] },
        raw: true
      });
      if (sameSession) return res.json({ ...sameSession, sameSession: true, upcoming: sessionDate > todayStr });
    }

    const recentSubmission = await BhajanSubmission.findOne({
      where: {
        [Sequelize.Op.and]: [sameBhajan, { session_date: { [Sequelize.Op.gte]: sinceStr, [Sequelize.Op.lte]: todayStr } }]
      },
      order: [["session_date", "DESC"]],
      raw: true
    });
    if (recentSubmission) return res.json(recentSubmission);

    // Not sung lately but already booked for a coming session: said as a booking (it was shown as "last sung" on
    // a future date).
    const booked = await BhajanSubmission.findOne({
      where: { [Sequelize.Op.and]: [sameBhajan, { session_date: { [Sequelize.Op.gt]: todayStr } }] },
      order: [["session_date", "ASC"]],
      raw: true
    });
    res.json(booked ? { ...booked, upcoming: true } : null);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to check cooldown:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.api.coolDownFailed") });
  }
};

exports.getScaleSuggestions = async (req, res) => {
  try {
    const { title, singer_name, gender } = req.query;
    if (!title || !title.trim()) {
      return res.json({ singerPreviousScale: null, mostCommonGenderScale: null });
    }

    const cleanTitle = title.trim();
    const singersCatalog = await getSingersCatalog();
    const sameBhajan = await sameBhajanCondition(cleanTitle);

    let targetGender = gender ? gender.trim() : null;
    if (!targetGender && singer_name && singer_name.trim()) {
      const singerObj = singersCatalog.byLowerName.get(singer_name.trim().toLowerCase());
      if (singerObj && singerObj.gender) {
        targetGender = singerObj.gender;
      }
    }

    const validScaleCondition = {
      [Sequelize.Op.and]: [
        { [Sequelize.Op.ne]: null },
        { [Sequelize.Op.ne]: "" },
        { [Sequelize.Op.ne]: "Not specified" }
      ]
    };

    const prevSubPromise =
      singer_name && singer_name.trim()
        ? BhajanSubmission.findOne({
            where: {
              [Sequelize.Op.and]: [
                sameBhajan,
                {
                  singer_name: { [Sequelize.Op.like]: singer_name.trim() },
                  scale: validScaleCondition
                }
              ]
            },
            order: [
              ["created_at", "DESC"],
              ["session_date", "DESC"],
              ["id", "DESC"]
            ],
            attributes: ["scale"],
            raw: true
          })
        : Promise.resolve(null);

    let genderSubPromise = Promise.resolve([]);
    if (targetGender && ["Male", "Female"].includes(targetGender)) {
      const singerNamesList = singersCatalog.rows
        .filter((s) => s.gender === targetGender)
        .map((s) => s.name);

      genderSubPromise = BhajanSubmission.findAll({
        where: {
          [Sequelize.Op.and]: [
            sameBhajan,
            {
              [Sequelize.Op.or]: [
                { gender: targetGender },
                ...(singerNamesList.length > 0
                  ? [{ singer_name: { [Sequelize.Op.in]: singerNamesList } }]
                  : [])
              ],
              scale: validScaleCondition
            }
          ]
        },
        attributes: ["scale"],
        raw: true
      });
    }

    const [prevSubmission, genderSubmissions] = await Promise.all([
      prevSubPromise,
      genderSubPromise
    ]);

    const singerPreviousScale =
      prevSubmission && prevSubmission.scale ? prevSubmission.scale.trim() : null;

    let mostCommonGenderScale = null;
    if (genderSubmissions && genderSubmissions.length > 0) {
      const counts = {};
      let maxCount = 0;
      let topScale = null;

      for (const sub of genderSubmissions) {
        const s = (sub.scale || "").trim();
        if (s && s !== "Not specified") {
          counts[s] = (counts[s] || 0) + 1;
          if (counts[s] > maxCount) {
            maxCount = counts[s];
            topScale = s;
          }
        }
      }

      if (topScale) {
        mostCommonGenderScale = {
          gender: targetGender,
          scale: topScale
        };
      }
    }

    res.json({
      singerPreviousScale,
      mostCommonGenderScale
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to get scale suggestions:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.api.scalesFailed") });
  }
};

exports.getSingers = async (req, res) => {
  try {
    const singersCatalog = await getSingersCatalog();
    const singers = singersCatalog.rows.map((s) => ({
      id: s.id,
      name: s.name,
      gender: s.gender || null
    }));
    res.json(singers);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to load singers:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.api.singersFailed") });
  }
};

exports.getDeityRules = async (req, res) => {
  try {
    const { deityOrderKey } = require("../services/helpers");
    const date = req.query.date || "default";
    let rules = await DeityRule.findAll({ where: { session_date: date }, raw: true });
    if (rules.length === 0 && date !== "default") {
      rules = await DeityRule.findAll({ where: { session_date: "default" }, raw: true });
    }
    rules.sort((a, b) => deityOrderKey(a.deity_name) - deityOrderKey(b.deity_name));
    res.json(rules);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Failed to load deity rules:`, error);
    res.status(500).json({ error: i18n.say(req, "srv.api.rulesFailed") });
  }
};

exports.recordHeartbeat = async (req, res) => {
  try {
    const sessionId = resolveVisitorId(req, res);
    if (!sessionId) return res.json({ success: false });

    const admin = req.session?.admin || null;
    const singer = req.session?.singer || null;
    // The same labels as the activity tracker: a visitor is a "guest" ("user" dropped them out of the Activity
    // Monitor's counts as soon as a heartbeat came in; audit P6.5).
    const userType = admin
      ? admin.role === "super_admin"
        ? "super_admin"
        : "admin"
      : singer
        ? "singer"
        : "guest";
    const adminId = admin ? admin.id : null;
    let username = "Guest Devotee";
    if (admin) {
      const adminName = admin.display_name || admin.displayName || admin.username || "Admin";
      const adminTitleStr = admin.title ? ` (${admin.title})` : "";
      username = `${adminName}${adminTitleStr}`;
    } else if (singer && singer.name) {
      username = singer.name;
    }

    const pageUrl = req.body.page || "/";
    const section = getSectionName(pageUrl.split("?")[0]);

    // Kept in memory and written with the next flush (audit P6.0).
    notePresence({
      session_id: sessionId,
      admin_id: adminId,
      username,
      user_type: userType,
      current_page: pageUrl,
      last_section: section,
      ip_address: req.ip || req.socket?.remoteAddress || "127.0.0.1",
      last_seen_at: new Date()
    });

    res.json({ success: true });
  } catch (error) {
    console.error("Record heartbeat error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

exports.recordOffline = async (req, res) => {
  try {
    const sessionId = req.cookies?.bp_vid || req.session?.visitorId;
    if (sessionId) {
      forgetPresence(sessionId);
      await UserPresence.update(
        { last_seen_at: new Date(0) },
        { where: { session_id: sessionId } }
      );
    }
    res.json({ success: true });
  } catch (error) {
    console.error("Record offline error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};
