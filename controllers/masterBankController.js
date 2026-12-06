const MasterBhajan = require("../models/MasterBhajan");
const i18n = require("../services/i18n");
const BhajanSubmission = require("../models/BhajanSubmission");
const sequelize = require("../config/database");
const { Sequelize, Op } = require("sequelize");
const { invalidateMissingCount, getWesternScale, getLocalDateStr } = require("../services/helpers");
const {
  getMasterCatalog,
  invalidateMasterCache,
  normalizeTitleKey,
  titleLetter
} = require("../services/catalogCache");
const ExcelJS = require("exceljs");
const { validateMasterBhajanFields } = require("../services/validators");
const { serverFailed } = require("../services/errorResponse");
const SingerBookmark = require("../models/SingerBookmark");
const { deityTone, deityKey } = require("../services/deityTone");
const { parseRecording } = require("../services/recordingLink");
const { layoutLyrics } = require("../services/lyricsLayout");
const { scriptFor, editorUpdate, editorView } = require("../services/devanagariWords");
const { searchKey } = require("../public/js/ui/i18n");

// The admin's name as the Devanagari's last editor is recorded (multilingual module L9).
function adminName(req) {
  const admin = req.session && req.session.admin;
  return (admin && (admin.display_name || admin.displayName || admin.username)) || "Admin";
}

// The editor's answer about a bhajan's Devanagari, with the Songbook's search key for its title (`ts`).
function devaAnswer(row) {
  const deva = editorView(row);
  return { ...deva, ts: deva.current && deva.title_deva ? searchKey(deva.title_deva) : "" };
}
const { parseRaagNotes } = require("../services/raagNotes");
const { recordingsOf } = require("../services/bhajanRecordings");
// Each change to a bhajan goes in the audit log; its page shows the admins its last ones (release plan S8g).
const { describeBhajanChanges, recordSongbook, historyOf } = require("../services/songbookHistory");

// The signed-in singer's saved bhajans (their repertoire), newest first: the Songbook marks them in its rows and
// shows the latest under "Keep practising" (redesign R2.5), with the pitch they keep for it when they set one.
const PRACTISE_SHOWN = 12;
async function savedBhajansOf(singer, catalog) {
  if (!singer || !singer.id) return { savedIds: [], practise: [] };
  const rows = await SingerBookmark.findAll({
    where: { singer_id: singer.id },
    attributes: ["master_id", "custom_scale"],
    order: [
      ["created_at", "DESC"],
      ["id", "DESC"]
    ],
    raw: true
  });
  const savedIds = [];
  const practise = [];
  for (const row of rows) {
    const bhajan = catalog.fullById.get(Number(row.master_id));
    if (!bhajan || savedIds.includes(bhajan.id)) continue;
    savedIds.push(bhajan.id);
    if (practise.length < PRACTISE_SHOWN) practise.push({ bhajan, customScale: (row.custom_scale || "").trim() });
  }
  return { savedIds, practise };
}

exports.showMasterBank = async (req, res) => {
  try {
    const catalog = await getMasterCatalog();
    const isAdmin = !!(req.session && (req.session.adminUserId || req.session.admin));
    const isSuperAdmin = Boolean(
      res.locals.isSuperAdmin ||
        (req.session &&
          req.session.admin &&
          String(req.session.admin.role || "").toLowerCase() === "super_admin")
    );
    const singer = (req.session && req.session.singer) || null;
    const { savedIds, practise } = await savedBhajansOf(singer, catalog);
    res.render("master-bank", {
      bhajans: catalog.lightRows,
      catalogVersion: catalog.catalogVersion,
      aggregates: catalog.aggregates,
      // in the reader's language, as the tab names it (L10)
      pageTitle: (res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE)).t("common.tab.bank"),
      page: "master-bank",
      isAdmin,
      isSuperAdmin,
      isSinger: Boolean(singer && singer.id),
      // The pitch the rows show: a signed-in woman sees the bhajans' female pitch; everyone else the male pitch
      // first, with a switch.
      voice: singer && /^f/i.test(String(singer.gender || "")) ? "f" : "m",
      savedIds,
      practise,
      titleLetter,
      westernKey: getWesternScale
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] showMasterBank error:`, error);
    serverFailed(req, res, error, "load the Master Bank");
  }
};

exports.getCatalogJson = async (req, res) => {
  try {
    const catalog = await getMasterCatalog();
    // The Songbook asks for ?v=<the version it was rendered with>: that URL's answer never changes (the
    // version is a hash of it). Without it, or for an older one, the current catalog, cached briefly.
    const current = typeof req.query.v === "string" && req.query.v === catalog.catalogVersion;
    res.set(
      "Cache-Control",
      current ? "public, max-age=31536000, immutable" : "public, max-age=300, stale-while-revalidate=600"
    );
    res.type("application/json");
    return res.send(catalog.catalogJson);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] getCatalogJson error:`, error);
    return res.status(500).json({ success: false, error: i18n.say(req, "srv.api.catalogFailed") });
  }
};

function normalizeDeityString(str) {
  if (!str) return str;
  return str
    .split(",")
    .map((s) => {
      const trimmed = s.trim();
      const lower = trimmed.toLowerCase();
      if (
        lower === "vittala" ||
        lower === "vithhala" ||
        lower === "vithala" ||
        lower === "vitthala"
      ) {
        return "Vitthala";
      }
      if (
        lower === "anjaneya" ||
        lower === "aanjaneya" ||
        lower === "hanuman" ||
        lower === "maruti" ||
        lower === "maruthi"
      ) {
        return "Hanuman";
      }
      return trimmed;
    })
    .join(", ");
}

exports.addMasterBhajan = async (req, res) => {
  try {
    const checked = validateMasterBhajanFields(req.body, { requireTitle: true });
    if (!checked.valid) {
      return res.status(400).json({ success: false, error: checked.errors.join(" ") });
    }
    const {
      title: cleanTitle,
      deity,
      raga,
      raga_notes,
      tempo,
      level,
      shruti,
      shruti_female,
      language,
      lyrics,
      sheet_filename,
      recording_url,
      title_deva,
      lyrics_deva
    } = checked.data;
    const cleanDeity = normalizeDeityString(deity);
    const deva = editorUpdate({}, { title_deva, lyrics_deva, checked: (req.body || {}).lyrics_deva_checked }, { lyrics, by: adminName(req) });
    const created = await MasterBhajan.create({
      title: cleanTitle,
      deity: cleanDeity,
      raga,
      raga_notes,
      tempo,
      level,
      shruti,
      shruti_female,
      language,
      lyrics,
      sheet_filename: sheet_filename || null,
      recording_url: recording_url || null,
      is_active: true,
      origin: "admin",
      ...deva
    });
    invalidateMasterCache();
    invalidateMissingCount();
    await recordSongbook(req, "ADD", created, `${cleanDeity}${raga ? `, raag ${raga}` : ""}`);
    // tone and key: the deity's colour and emblem, for the Songbook's new row (services/deityTone.js).
    res.json({ success: true, bhajan: created, tone: deityTone(cleanDeity), key: deityKey(cleanDeity), deva: devaAnswer(created.get({ plain: true })) });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] addMasterBhajan error:`, error);
    res.status(500).json({ error: "Failed to add bhajan to catalog." });
  }
};

exports.updateMasterBhajan = async (req, res) => {
  try {
    const checked = validateMasterBhajanFields(req.body);
    if (!checked.valid) {
      return res.status(400).json({ success: false, error: checked.errors.join(" ") });
    }
    const {
      title,
      deity,
      level,
      tempo,
      raga,
      raga_notes,
      shruti,
      shruti_female,
      language,
      lyrics,
      sheet_filename,
      recording_url,
      title_deva,
      lyrics_deva
    } = checked.data;

    const updateFields = {
      title,
      deity: normalizeDeityString(deity),
      level,
      tempo,
      raga,
      raga_notes,
      shruti,
      shruti_female,
      language,
      lyrics,
      // A corrected bhajan keeps its corrections when master_bhajans.json changes.
      admin_modified: true
    };
    if (sheet_filename !== undefined) {
      updateFields.sheet_filename = sheet_filename || null;
    }
    if (recording_url !== undefined) {
      updateFields.recording_url = recording_url || null;
    }
    // The title and words in Devanagari, when the editor sent them (multilingual module L9).
    let devaRow = null;
    if (title_deva !== undefined && lyrics_deva !== undefined) {
      const stored = await MasterBhajan.findByPk(req.params.id, {
        attributes: ["lyrics", "title_deva", "lyrics_deva", "lyrics_deva_from", "lyrics_deva_checked_at"],
        raw: true
      });
      if (stored) {
        const after = lyrics !== undefined ? lyrics : stored.lyrics;
        const deva = editorUpdate(stored, { title_deva, lyrics_deva, checked: (req.body || {}).lyrics_deva_checked }, { lyrics: after, by: adminName(req) });
        Object.assign(updateFields, deva);
        devaRow = { ...stored, ...deva, lyrics: after };
      }
    }

    const before = await MasterBhajan.findByPk(req.params.id, { raw: true });
    await MasterBhajan.update(updateFields, { where: { id: req.params.id } });
    invalidateMasterCache();
    invalidateMissingCount();
    const changes = before ? describeBhajanChanges(before, updateFields) : [];
    if (changes.length) await recordSongbook(req, "EDIT", { id: before.id, title: updateFields.title || before.title }, changes.join("; "));

    // The deity as saved, its colour and its emblem, for the Songbook's row (redesign R2.5, R7.2).
    const saved = updateFields.deity === undefined ? {} : { deity: updateFields.deity, tone: deityTone(updateFields.deity), key: deityKey(updateFields.deity) };
    // and the recording link in its tidy form, as the editor shows it next time.
    if (recording_url !== undefined) saved.recording_url = recording_url || "";
    // and the Devanagari as stored, for the editor next time and the Songbook's search.
    if (devaRow) saved.deva = devaAnswer(devaRow);
    res.json({ success: true, message: "Bhajan updated successfully!", ...saved });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] updateMasterBhajan error:`, error);
    res.status(500).json({ error: "Failed to update bhajan." });
  }
};

// A bhajan's recording link alone (2026-12-02), for scripts/link-youtube-recordings.js, which finds each bhajan's
// video on the two YouTube channels the user named. Only the link changes: the bhajan is not marked as corrected, so
// its words and details still follow master_bhajans.json (and the catalogue sync never takes a link away). With
// only_if_empty, a bhajan that has a link keeps it; the answer says whether anything changed and what the link is.
exports.setRecordingLink = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, error: "Invalid bhajan ID." });
    }
    const body = req.body || {};
    if (typeof body.recording_url !== "string") {
      return res.status(400).json({ success: false, error: "A recording link (recording_url) is required; an empty one takes the link away." });
    }
    const checked = validateMasterBhajanFields({ recording_url: body.recording_url });
    if (!checked.valid) {
      return res.status(400).json({ success: false, error: checked.errors.join(" ") });
    }
    const link = checked.data.recording_url || null;
    const where = body.only_if_empty === true ? { id, [Op.or]: [{ recording_url: null }, { recording_url: "" }] } : { id };
    const before = await MasterBhajan.findByPk(id, { attributes: ["id", "title", "recording_url"], raw: true });
    const [changed] = await MasterBhajan.update({ recording_url: link }, { where });
    const bhajan = await MasterBhajan.findByPk(id, { attributes: ["id", "recording_url"], raw: true });
    if (!bhajan) return res.status(404).json({ success: false, error: "No bhajan has this ID." });
    if (changed) invalidateMasterCache();
    const linkChange = changed && before ? describeBhajanChanges(before, { recording_url: link }) : [];
    if (linkChange.length) await recordSongbook(req, "RECORDING", before, linkChange.join("; "));
    res.json({ success: true, changed: changed > 0, recording_url: bhajan.recording_url || "" });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] setRecordingLink error:`, error);
    res.status(500).json({ success: false, error: "Failed to save the recording link." });
  }
};

exports.restoreMasterBhajan = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, error: "Invalid bhajan ID." });
    }

    const [updatedCount] = await MasterBhajan.update(
      { is_active: true },
      { where: { id, is_active: false } }
    );
    if (!updatedCount) {
      const existing = await MasterBhajan.findByPk(id);
      if (!existing) return res.status(404).json({ success: false, error: "Bhajan not found." });
      return res.status(409).json({ success: false, error: "Bhajan is already active." });
    }

    invalidateMasterCache();
    invalidateMissingCount();
    await recordSongbook(req, "RESTORE", await MasterBhajan.findByPk(id, { attributes: ["id", "title"], raw: true }), null);
    return res.json({ success: true, message: "Bhajan restored to active catalog." });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] restoreMasterBhajan error:`, error);
    return res.status(500).json({ success: false, error: "Failed to restore bhajan." });
  }
};
exports.deleteMasterBhajan = async (req, res) => {
  try {
    // Soft-delete / archive to preserve historical foreign references
    const [archived] = await MasterBhajan.update({ is_active: false }, { where: { id: req.params.id, is_active: true } });
    invalidateMasterCache();
    invalidateMissingCount();
    if (archived) await recordSongbook(req, "ARCHIVE", await MasterBhajan.findByPk(req.params.id, { attributes: ["id", "title"], raw: true }), null);
    res.json({ success: true, message: "Bhajan archived successfully" });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] deleteMasterBhajan error:`, error);
    res.status(500).json({ error: "Failed to archive bhajan." });
  }
};

exports.exportMaster = async (req, res) => {
  try {
    const catalog = await getMasterCatalog();
    const allBhajans = catalog.fullRows;

    const format = (req.query.format || "json").toLowerCase();
    if (format === "excel" || format === "xlsx") {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet("Master Bhajans");
      sheet.addRow([
        "ID",
        "Title",
        "Deity",
        "Tempo",
        "Raag",
        "Raag Notes",
        "Shruti (Gents)",
        "Shruti (Ladies)",
        "Language",
        "Lyrics",
        "Recording"
      ]);
      allBhajans.forEach((b) => {
        sheet.addRow([
          b.id,
          b.title,
          b.deity,
          b.tempo,
          b.raga,
          b.raga_notes,
          b.shruti,
          b.shruti_female,
          b.language,
          b.lyrics,
          b.recording_url || ""
        ]);
      });
      const buffer = await workbook.xlsx.writeBuffer();
      res.setHeader("Content-Disposition", "attachment; filename=master_bhajans.xlsx");
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      return res.send(Buffer.from(buffer));
    }

    const jsonString = JSON.stringify(allBhajans, null, 2);
    res.setHeader("Content-disposition", "attachment; filename=cleaned_master_bhajans.json");
    res.setHeader("Content-type", "application/json");
    res.send(jsonString);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] exportMaster error:`, error);
    serverFailed(req, res, error, "export the Master Bank");
  }
};

exports.showArchivedMasterBank = async (req, res) => {
  try {
    const isAdmin = !!(req.session && (req.session.adminUserId || req.session.admin));
    const q = (req.query.q || "").toString().trim();
    const limit = 50;
    const requestedPage = Math.max(1, parseInt(req.query.page, 10) || 1);

    const where = { is_active: false };
    if (q) {
      const orConditions = [{ title: { [Op.like]: `%${q}%` } }, { deity: { [Op.like]: `%${q}%` } }];
      if (/^\d+$/.test(q)) {
        orConditions.push({ id: Number(q) });
      }
      where[Op.or] = orConditions;
    }

    const totalCount = await MasterBhajan.count({ where });
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    const pageNum = Math.min(requestedPage, totalPages);
    const offset = (pageNum - 1) * limit;

    const archivedBhajans = await MasterBhajan.findAll({
      where,
      attributes: ["id", "title", "deity", "tempo", "shruti"],
      order: [["title", "ASC"]],
      limit,
      offset
    });

    const ids = archivedBhajans.map((b) => b.id);
    const refMap = new Map();
    if (ids.length > 0) {
      try {
        const placeholders = ids.map(() => "?").join(",");
        const [refs] = await sequelize.query(
          `SELECT master_bhajan_id, COUNT(*) as ref_count
           FROM diwali_participant_bhajans
           WHERE master_bhajan_id IN (${placeholders})
           GROUP BY master_bhajan_id`,
          { replacements: ids }
        );
        (refs || []).forEach((r) => refMap.set(Number(r.master_bhajan_id), r.ref_count));
      } catch (_) {
        // Optional Diwali reference table might not exist on minimal fixture DBs
      }
    }

    const bhajansWithRefs = archivedBhajans.map((b) => ({
      ...b.toJSON(),
      refCount: refMap.get(b.id) || 0
    }));

    res.render("admin-archived-master", {
      pageTitle: "Archived bhajans",
      isAdminPage: true,
      page: "archived-master",
      bhajans: bhajansWithRefs,
      totalCount,
      pageNum,
      totalPages,
      query: q,
      isAdmin,
      isSuperAdmin: Boolean(req.session && req.session.admin && req.session.admin.role === "super_admin")
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Error loading archived bhajans:`, error);
    serverFailed(req, res, error, "load the archived bhajans");
  }
};

exports.searchMasterBhajans = async (req, res) => {
  try {
    const rawQuery = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    if (!rawQuery) {
      return res.json({ results: [] });
    }

    const tokens = rawQuery.split(/\s+/).filter(Boolean);
    const catalog = await getMasterCatalog();
    const matches = [];

    for (const item of catalog.lightRows) {
      const titleLower = (item.title || "").toLowerCase();
      const deityLower = (item.deity || "").toLowerCase();
      const ragaLower = (item.raga || "").toLowerCase();
      const combined = `${titleLower} ${deityLower} ${ragaLower}`;

      if (!tokens.every((t) => combined.includes(t))) continue;

      let rank = 3;
      if (titleLower === rawQuery) rank = 0;
      else if (titleLower.startsWith(rawQuery)) rank = 1;
      else if (titleLower.includes(rawQuery)) rank = 2;

      matches.push({ item, rank });
    }

    matches.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return (a.item.title || "").localeCompare(b.item.title || "");
    });

    const results = matches.slice(0, 15).map(({ item }) => ({
      id: item.id,
      title: item.title,
      deity: item.deity,
      raga: item.raga || "",
      tempo: item.tempo || "",
      shruti: item.shruti || "",
      shruti_female: item.shruti_female || ""
    }));

    return res.json({ results });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] searchMasterBhajans error:`, error);
    return res.status(500).json({ error: i18n.say(req, "srv.api.searchFailed") });
  }
};

exports.reconcileBhajan = async (req, res) => {
  try {
    const { submitted_title, action, master_bhajan_id } = req.body;

    if (!submitted_title) {
      return res.status(400).json({ error: "submitted_title is required." });
    }

    if (action === "link") {
      if (!master_bhajan_id) {
        return res.status(400).json({ error: "master_bhajan_id is required for link action." });
      }

      const catalog = await getMasterCatalog();
      const master = catalog.fullById.get(Number(master_bhajan_id));
      if (!master || !master.is_active) {
        return res.status(404).json({ error: "Active Master bhajan not found." });
      }

      const exactLowerSubmitted = String(submitted_title).trim().toLowerCase();
      const normSubmitted = normalizeTitleKey(submitted_title);

      const allSubmissions = await BhajanSubmission.findAll({
        attributes: ["id", "title"],
        raw: true
      });

      const toUpdate = allSubmissions.filter((s) => {
        const lower = (s.title || "").trim().toLowerCase();
        return (
          lower === exactLowerSubmitted ||
          (normSubmitted && normalizeTitleKey(s.title) === normSubmitted)
        );
      });

      if (toUpdate.length > 0) {
        const ids = toUpdate.map((s) => s.id);
        await BhajanSubmission.update(
          { title: master.title, master_id: master.id },
          { where: { id: { [Sequelize.Op.in]: ids } } }
        );
        invalidateMissingCount();
      }

      return res.json({
        success: true,
        updatedCount: toUpdate.length,
        masterTitle: master.title
      });
    }

    return res.json({ success: true, action: "add" });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] reconcileBhajan error:`, error);
    res.status(500).json({ error: "Failed to reconcile bhajan." });
  }
};

// The signed-in singer and one bhajan (redesign R2.5): saved or not (with the pitch and notes they keep for it), how
// often they sang it here and when last (their past bhajans, matched by name and by the bhajan or its title), the
// next session they marked it for, and the pitch the page offers them first: the one they keep, else the one they
// last sang it in, else their usual pitch, else the bhajan's own pitch for their voice.
async function singerWithBhajan(singer, bhajan) {
  if (!singer || !singer.id) return null;
  const today = getLocalDateStr();
  const lower = (col) => sequelize.fn("lower", sequelize.fn("trim", sequelize.col(col)));
  const [bookmark, rows] = await Promise.all([
    SingerBookmark.findOne({ where: { singer_id: singer.id, master_id: bhajan.id }, raw: true }),
    BhajanSubmission.findAll({
      where: {
        [Op.and]: [
          sequelize.where(lower("singer_name"), String(singer.name || "").trim().toLowerCase()),
          {
            [Op.or]: [
              { master_id: bhajan.id },
              sequelize.where(lower("title"), String(bhajan.title || "").trim().toLowerCase())
            ]
          }
        ]
      },
      attributes: ["session_date", "scale"],
      order: [["session_date", "DESC"]],
      raw: true
    })
  ]);
  const sung = rows.filter((r) => String(r.session_date) < today);
  const coming = rows.filter((r) => String(r.session_date) >= today);
  const female = /^f/i.test(String(singer.gender || ""));
  const kept = String((bookmark && bookmark.custom_scale) || "").trim();
  const last = sung.length ? String(sung[0].scale || "").trim() : "";
  const usual = String(singer.preferred_scale || "").trim();
  const voice = String((female ? bhajan.shruti_female : bhajan.shruti) || "").trim();
  const pick = [
    [kept, "saved"],
    [last, "last"],
    [usual, "usual"],
    [voice, "voice"]
  ].find(([scale]) => scale && scale !== "-");
  return {
    saved: Boolean(bookmark),
    keptScale: kept,
    notes: String((bookmark && bookmark.notes) || ""),
    sungCount: sung.length,
    lastSung: sung.length ? String(sung[0].session_date) : null,
    nextMarked: coming.length ? String(coming[coming.length - 1].session_date) : null,
    pitch: pick ? { scale: pick[0], source: pick[1] } : null,
    female
  };
}

exports.showBhajanDetails = async (req, res) => {
  try {
    const rawId = req.params.id;
    if (!rawId || rawId === "null" || rawId === "undefined") {
      return res.status(404).render("not-found", {
        pageTitle: i18n.say(req, "srv.bhajan.notFound"),
        message: i18n.say(req, "srv.bhajan.unknown"),
        pageCSS: null
      });
    }

    const trimmed = String(rawId).trim();
    const catalog = await getMasterCatalog();
    let bhajan = null;

    if (/^\d+$/.test(trimmed)) {
      bhajan = catalog.fullById.get(parseInt(trimmed, 10)) || null;
    } else {
      const decoded = decodeURIComponent(trimmed).trim().toLowerCase();
      bhajan =
        catalog.byExactLowerTitle.get(decoded) ||
        catalog.byNormTitle.get(normalizeTitleKey(decoded)) ||
        null;
      if (!bhajan) {
        const dbRow = await MasterBhajan.findOne({
          where: {
            is_active: true,
            title: { [Sequelize.Op.like]: decodeURIComponent(trimmed) }
          },
          raw: true
        });
        if (dbRow) bhajan = dbRow;
      }
    }

    if (!bhajan || !bhajan.is_active) {
      return res.status(404).render("not-found", {
        pageTitle: i18n.say(req, "srv.bhajan.notFound"),
        message: i18n.say(req, "srv.bhajan.archived"),
        pageCSS: null
      });
    }

    const isAdmin = !!(req.session && (req.session.adminUserId || req.session.admin));
    const singer = (req.session && req.session.singer) || null;
    const mine = await singerWithBhajan(singer, bhajan);
    // The group's own recordings of it (release plan S7d): the page shows without them if they cannot load.
    let ours = [];
    try {
      ours = await recordingsOf(bhajan);
    } catch (err) {
      console.error(`[Req ${req.id || ""}] Could not find the bhajan's recordings:`, err && err.message);
    }
    // In Hindi or Gujarati: the title and words in that script, where the Songbook has them (multilingual module L9).
    const script = scriptFor(bhajan, (res.locals.i18n && res.locals.i18n.lang) || "en");
    // Its last changes in the Songbook, for the admins (release plan S8g).
    const changes = isAdmin ? await historyOf(bhajan.id).catch(() => []) : [];

    res.render("bhajan-details", {
      bhajan,
      pageTitle: bhajan.title,
      pageCSS: null,
      page: "bhajan-details",
      isAdmin,
      isSinger: Boolean(mine),
      mine,
      recording: parseRecording(bhajan.recording_url),
      ours,
      changes,
      // The words as sung (a mala) and the raag's notes for the keyboard (R8, 2026-12-02).
      words: layoutLyrics(bhajan.lyrics),
      script,
      scriptWords: script ? layoutLyrics(script.words) : null,
      raagNotes: parseRaagNotes(bhajan.raga_notes),
      westernKey: getWesternScale
    });
  } catch (error) {
    console.error(`[Req ${req.id || ""}] Error in showBhajanDetails:`, error);
    res.status(404).render("not-found", {
      pageTitle: i18n.say(req, "srv.bhajan.notFound"),
      message: i18n.say(req, "srv.bhajan.notNow"),
      pageCSS: null
    });
  }
};
