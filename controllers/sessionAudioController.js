const { Op } = require("sequelize");
const i18n = require("../services/i18n");
const sequelize = require("../config/database");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const BhajanSubmission = require("../models/BhajanSubmission");
const audioStorageService = require("../services/audioStorageService");
const ActivityLog = require("../models/ActivityLog");
const notificationService = require("../services/notificationService");
const notificationTexts = require("../services/notificationTexts");
const { isValidCalendarDate } = require("../services/validators");
const { recordAudit, isSuperAdmin } = require("../services/auditLog");
const { isAllowedAudioUrl } = require("../services/r2UploadService");

// Every handler takes a real calendar date or nothing: the date goes into notification links and
// storage paths (audit P2.2). Answers 400 and returns null otherwise.
function sessionDateParam(req, res) {
  const { date } = req.params;
  if (!date || date !== date.trim() || !isValidCalendarDate(date)) {
    res.status(400).json({ error: i18n.say(req, "srv.audio.badDate") });
    return null;
  }
  return date;
}

/**
 * GET /admin/api/sessions/:date/audio
 * Returns the session audio recording, configured timestamps,
 * and the list of scheduled bhajans (with singers) for dropdown selection.
 */
exports.getSessionAudioData = async (req, res) => {
  try {
    const date = sessionDateParam(req, res);
    if (!date) return;

    // 1. Fetch current audio record (if any)
    const audio = await SessionAudio.findOne({
      where: { session_date: date },
      include: [
        {
          model: SessionAudioTimestamp,
          as: "timestamps"
        }
      ],
      order: [[{ model: SessionAudioTimestamp, as: "timestamps" }, "start_seconds", "ASC"]]
    });

    // 2. Fetch all bhajans scheduled for this session date (for the dropdown)
    const scheduledBhajans = await BhajanSubmission.findAll({
      where: { session_date: date },
      order: [["list_order", "ASC"], ["id", "ASC"]]
    });

    const bhajansList = scheduledBhajans.map((b) => ({
      id: b.id,
      title: b.title,
      singer_name: b.singer_name,
      partner_name: b.partner_name,
      deity: b.deity,
      scale: b.scale,
      speed: b.speed,
      list_order: b.list_order
    }));

    // 3. Fetch Cloudflare R2 files list (?files=0 leaves it out: the studio's Publish section needs only the
    // recording and its markers, and listing the bucket is a round trip to Cloudflare)
    const r2Result =
      req.query && req.query.files === "0"
        ? { configured: audioStorageService.isCloudflareConfigured(), message: "", files: [] }
        : await audioStorageService.listR2AudioFiles();

    res.json({
      success: true,
      session_date: date,
      audio: audio
        ? {
            id: audio.id,
            session_date: audio.session_date,
            title: audio.title,
            audio_url: audio.audio_url,
            storage_key: audio.storage_key,
            duration_seconds: audio.duration_seconds,
            duration_formatted: audioStorageService.formatSecondsToTimestamp(audio.duration_seconds),
            is_published: audio.is_published,
            timestamps: (audio.timestamps || []).map((t) => ({
              id: t.id,
              submission_id: t.submission_id,
              bhajan_title: t.bhajan_title,
              singer_name: t.singer_name,
              deity: t.deity,
              start_seconds: t.start_seconds,
              start_formatted: audioStorageService.formatSecondsToTimestamp(t.start_seconds),
              end_seconds: t.end_seconds,
              end_formatted: t.end_seconds ? audioStorageService.formatSecondsToTimestamp(t.end_seconds) : null,
              order_index: t.order_index
            }))
          }
        : null,
      scheduledBhajans: bhajansList,
      cloudflare: {
        configured: r2Result.configured,
        message: r2Result.message,
        files: r2Result.files || []
      }
    });
  } catch (err) {
    console.error("getSessionAudioData error:", err);
    res.status(500).json({ error: "Failed to load session audio data." });
  }
};

/**
 * POST /admin/api/sessions/:date/audio
 * Upserts the audio recording for this session.
 */
exports.saveSessionAudio = async (req, res) => {
  try {
    const date = sessionDateParam(req, res);
    if (!date) return;
    let { audio_url, storage_key, title, duration_seconds, is_published } = req.body;

    if (!date) return res.status(400).json({ error: "Session date is required." });

    // If storage_key is provided without audio_url, compute public url
    if (!audio_url && storage_key) {
      audio_url = audioStorageService.getPublicUrlForKey(storage_key);
    }

    if (!audio_url || !audio_url.trim()) {
      return res.status(400).json({ error: "Audio URL or Cloudflare storage key is required." });
    }

    audio_url = audio_url.trim();
    // Only this site's bucket (or a page path): any address used to be stored and played (audit P2.18).
    if (!isAllowedAudioUrl(audio_url)) {
      return res.status(400).json({ error: "The recording's address must be in this site's Cloudflare R2 bucket." });
    }
    title = (title && title.trim()) || `Session Recording – ${date}`;
    duration_seconds = parseInt(duration_seconds, 10) || 0;
    is_published = typeof is_published === "boolean" ? is_published : true;

    // Replacing a session's published recording is for super admins (audit P2.8).
    const before = await SessionAudio.findOne({ where: { session_date: date }, attributes: ["id", "audio_url", "is_published"] });
    const replacing = Boolean(before && before.audio_url && before.audio_url !== audio_url);
    if (replacing && !isSuperAdmin(req)) {
      return res.status(403).json({ error: "This session already has a published recording. Only a super admin can replace it." });
    }

    let [audio, created] = await SessionAudio.findOrCreate({
      where: { session_date: date },
      defaults: {
        session_date: date,
        title,
        audio_url,
        storage_key: storage_key || null,
        duration_seconds,
        is_published
      }
    });

    if (!created) {
      audio.title = title;
      audio.audio_url = audio_url;
      audio.storage_key = storage_key || null;
      if (duration_seconds > 0) audio.duration_seconds = duration_seconds;
      audio.is_published = is_published;
      await audio.save();
    }

    // Log admin activity
    try {
      await ActivityLog.create({
        action: created ? "CREATE_SESSION_AUDIO" : "UPDATE_SESSION_AUDIO",
        details: `Linked audio recording for session ${date}: "${title}"`,
        session_id: date,
        user_type: "admin",
        admin_id: req.session?.admin?.id || null,
        username: req.session?.admin?.display_name || req.session?.admin?.username || "Admin",
        section: "Session Audio",
        // Required: without it these entries failed and were never written (audit P6.11).
        page_url: String(req.originalUrl || "/admin").slice(0, 500),
        method: req.method || "POST",
        ip_address: req.ip || "127.0.0.1"
      });
    } catch (_) {}
    if (created || replacing) {
      await recordAudit(req, replacing ? "RECORDING_REPLACE" : "RECORDING_PUBLISH", `session ${date}`, `"${title}" ${audio_url}`);
    }

    // Everyone is told once a session's recording is out: when it is first published, not each time it is saved
    // again or its title changed (release plan S4.4). The key is the studio's Publish key too.
    if (audio.is_published && (created || !before || !before.is_published)) {
      try {
        const dParts = String(date).split("-");
        let formattedDate = date;
        let dayName = "";
        if (dParts.length === 3) {
          const dObj = new Date(parseInt(dParts[0], 10), parseInt(dParts[1], 10) - 1, parseInt(dParts[2], 10));
          dayName = dObj.toLocaleDateString("en-US", { weekday: "long" });
          formattedDate = dObj.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
        }
        // In each singer's language (multilingual module L8); the English as it always was.
        const texts = notificationTexts.inEveryLanguage((tr) => {
          const english = tr.lang === "en";
          const weekday = dayName ? (english ? dayName : notificationTexts.weekdayOf(tr, date)) : "";
          const when = english ? formattedDate : notificationTexts.fullDateOf(tr, date);
          return {
            title: tr.t("srv.push.audio.title"),
            body: weekday ? tr.t("srv.push.audio.body", { weekday, date: when }) : tr.t("srv.push.audio.bodyDate", { date: when })
          };
        });

        await notificationService.createAndBroadcast({
          type: "session_audio_published",
          texts,
          link: `/plan-view?session_date=${date}`,
          eventKey: `session_audio:${date}`,
          metadata: {
            session_date: date,
            audio_id: audio.id,
            title: audio.title
          }
        });
      } catch (notifErr) {
        console.error("Failed to broadcast session audio notification:", notifErr);
      }
    }

    res.json({
      success: true,
      message: created ? "Audio recording linked successfully." : "Audio recording updated.",
      audio: {
        id: audio.id,
        session_date: audio.session_date,
        title: audio.title,
        audio_url: audio.audio_url,
        storage_key: audio.storage_key,
        duration_seconds: audio.duration_seconds,
        is_published: audio.is_published
      }
    });
  } catch (err) {
    console.error("saveSessionAudio error:", err);
    res.status(500).json({ error: "Failed to save session audio recording." });
  }
};

/**
 * POST /admin/api/sessions/:date/audio/timestamps
 * Saves or updates timestamps for the session audio.
 */
exports.saveAudioTimestamps = async (req, res) => {
  try {
    const date = sessionDateParam(req, res);
    if (!date) return;
    const { timestamps } = req.body;
    if (!Array.isArray(timestamps)) {
      return res.status(400).json({ error: "Timestamps array is required." });
    }

    const audio = await SessionAudio.findOne({ where: { session_date: date } });
    if (!audio) {
      return res.status(404).json({ error: "No audio recording found for this session. Please link an audio recording first." });
    }

    const newRows = [];
    for (let i = 0; i < timestamps.length; i++) {
      const t = timestamps[i];
      if (!t.bhajan_title || !t.singer_name) continue;

      const startSec = audioStorageService.parseTimestampToSeconds(t.start_timestamp != null ? t.start_timestamp : t.start_seconds);
      const endSec = t.end_timestamp != null || t.end_seconds != null
        ? audioStorageService.parseTimestampToSeconds(t.end_timestamp != null ? t.end_timestamp : t.end_seconds)
        : null;
      const submissionId = Number.parseInt(t.submission_id, 10);

      newRows.push({
        session_audio_id: audio.id,
        submission_id: Number.isSafeInteger(submissionId) && submissionId > 0 ? submissionId : null,
        // shown on the public plan's marker list: text with a length limit (audit P2.3)
        bhajan_title: String(t.bhajan_title).trim().slice(0, 200),
        singer_name: String(t.singer_name).trim().slice(0, 120),
        deity: t.deity ? String(t.deity).trim().slice(0, 80) : null,
        start_seconds: startSec,
        end_seconds: endSec,
        order_index: typeof t.order_index === "number" ? t.order_index : i
      });
    }

    // Sort by start_seconds
    newRows.sort((a, b) => a.start_seconds - b.start_seconds);

    // The old set is replaced in one transaction, so a failed save keeps it. A link to a bhajan
    // that no longer exists (deleted or re-imported meanwhile) is dropped, keeping the
    // timestamp: one stale id used to make the insert fail after every timestamp was deleted.
    let unlinked = 0;
    const createdTimestamps = await sequelize.transaction(async (transaction) => {
      const requestedIds = [...new Set(newRows.map((row) => row.submission_id).filter(Boolean))];
      const existing = requestedIds.length
        ? await BhajanSubmission.findAll({
            attributes: ["id"],
            where: { id: { [Op.in]: requestedIds } },
            raw: true,
            transaction
          })
        : [];
      const knownIds = new Set(existing.map((row) => Number(row.id)));
      for (const row of newRows) {
        if (row.submission_id && !knownIds.has(row.submission_id)) {
          row.submission_id = null;
          unlinked++;
        }
      }

      await SessionAudioTimestamp.destroy({ where: { session_audio_id: audio.id }, transaction });
      return newRows.length > 0 ? SessionAudioTimestamp.bulkCreate(newRows, { transaction }) : [];
    });

    // Log admin activity
    try {
      await ActivityLog.create({
        action: "UPDATE_AUDIO_TIMESTAMPS",
        details: `Updated ${newRows.length} bhajan timestamps for session ${date}`,
        session_id: date,
        user_type: "admin",
        admin_id: req.session?.admin?.id || null,
        username: req.session?.admin?.display_name || req.session?.admin?.username || "Admin",
        section: "Session Audio",
        // Required: without it these entries failed and were never written (audit P6.11).
        page_url: String(req.originalUrl || "/admin").slice(0, 500),
        method: req.method || "POST",
        ip_address: req.ip || "127.0.0.1"
      });
    } catch (_) {}

    res.json({
      success: true,
      message:
        `Saved ${createdTimestamps.length} bhajan timestamps.` +
        (unlinked > 0
          ? ` ${unlinked} pointed to a bhajan that is no longer in this session's list, so they are kept without that link.`
          : ""),
      count: createdTimestamps.length,
      unlinked,
      timestamps: createdTimestamps.map((t) => ({
        id: t.id,
        submission_id: t.submission_id,
        bhajan_title: t.bhajan_title,
        singer_name: t.singer_name,
        deity: t.deity,
        start_seconds: t.start_seconds,
        start_formatted: audioStorageService.formatSecondsToTimestamp(t.start_seconds),
        end_seconds: t.end_seconds,
        end_formatted: t.end_seconds ? audioStorageService.formatSecondsToTimestamp(t.end_seconds) : null,
        order_index: t.order_index
      }))
    });
  } catch (err) {
    console.error("saveAudioTimestamps error:", err);
    res.status(500).json({ error: "Failed to save audio timestamps." });
  }
};

/**
 * DELETE /admin/api/sessions/:date/audio
 * Unlinks the audio recording and associated timestamps.
 */
exports.deleteSessionAudio = async (req, res) => {
  try {
    const date = sessionDateParam(req, res);
    if (!date) return;
    const audio = await SessionAudio.findOne({ where: { session_date: date } });
    if (!audio) {
      return res.status(404).json({ error: "No audio recording found for this session." });
    }

    await SessionAudioTimestamp.destroy({ where: { session_audio_id: audio.id } });
    await audio.destroy();
    await recordAudit(req, "RECORDING_REMOVE", `session ${date}`, `"${audio.title}" ${audio.audio_url}`);

    try {
      await ActivityLog.create({
        action: "DELETE_SESSION_AUDIO",
        details: `Removed audio recording for session ${date}`,
        session_id: date,
        user_type: "admin",
        admin_id: req.session?.admin?.id || null,
        username: req.session?.admin?.display_name || req.session?.admin?.username || "Admin",
        section: "Session Audio",
        // Required: without it these entries failed and were never written (audit P6.11).
        page_url: String(req.originalUrl || "/admin").slice(0, 500),
        method: req.method || "POST",
        ip_address: req.ip || "127.0.0.1"
      });
    } catch (_) {}

    res.json({ success: true, message: "Session audio removed successfully." });
  } catch (err) {
    console.error("deleteSessionAudio error:", err);
    res.status(500).json({ error: "Failed to remove session audio." });
  }
};

/**
 * GET /admin/api/cloudflare/audio-files
 * Fetches available files from Cloudflare R2 bucket.
 */
exports.getCloudflareAudioFiles = async (req, res) => {
  try {
    const r2Result = await audioStorageService.listR2AudioFiles();
    res.json({ success: true, ...r2Result });
  } catch (err) {
    console.error("getCloudflareAudioFiles error:", err);
    res.status(500).json({ error: "Failed to list Cloudflare R2 audio files." });
  }
};

/**
 * GET /api/sessions/:date/audio (Public / Devotee endpoint)
 * Returns the published session audio recording with timestamps.
 */
exports.getPublicSessionAudio = async (req, res) => {
  try {
    const date = sessionDateParam(req, res);
    if (!date) return;

    const audio = await SessionAudio.findOne({
      where: { session_date: date, is_published: true },
      include: [
        {
          model: SessionAudioTimestamp,
          as: "timestamps"
        }
      ],
      order: [[{ model: SessionAudioTimestamp, as: "timestamps" }, "start_seconds", "ASC"]]
    });

    if (!audio) {
      return res.json({ success: true, hasAudio: false, audio: null });
    }

    res.json({
      success: true,
      hasAudio: true,
      audio: {
        id: audio.id,
        session_date: audio.session_date,
        title: audio.title,
        audio_url: audio.audio_url,
        duration_seconds: audio.duration_seconds,
        duration_formatted: audioStorageService.formatSecondsToTimestamp(audio.duration_seconds),
        timestamps: (audio.timestamps || []).map((t) => ({
          id: t.id,
          submission_id: t.submission_id,
          bhajan_title: t.bhajan_title,
          singer_name: t.singer_name,
          deity: t.deity,
          start_seconds: t.start_seconds,
          start_formatted: audioStorageService.formatSecondsToTimestamp(t.start_seconds),
          end_seconds: t.end_seconds,
          end_formatted: t.end_seconds ? audioStorageService.formatSecondsToTimestamp(t.end_seconds) : null,
          order_index: t.order_index
        }))
      }
    });
  } catch (err) {
    console.error("getPublicSessionAudio error:", err);
    res.status(500).json({ error: i18n.say(req, "srv.audio.loadFailed") });
  }
};

/**
 * GET /api/singers/:singerName/audio-bhajans (Public / Devotee endpoint)
 * Returns all past bhajans sung by this singer with playable audio timestamps.
 */
exports.getSingerAudioBhajans = async (req, res) => {
  try {
    const { singerName } = req.params;
    if (!singerName) return res.status(400).json({ error: i18n.say(req, "srv.audio.noSinger") });

    const timestamps = await SessionAudioTimestamp.findAll({
      where: { singer_name: singerName },
      include: [
        {
          model: SessionAudio,
          as: "sessionAudio",
          where: { is_published: true }
        }
      ],
      order: [["created_at", "DESC"], ["start_seconds", "ASC"]]
    });

    const items = timestamps.map((t) => ({
      timestamp_id: t.id,
      submission_id: t.submission_id,
      bhajan_title: t.bhajan_title,
      singer_name: t.singer_name,
      deity: t.deity,
      session_date: t.sessionAudio.session_date,
      session_title: t.sessionAudio.title,
      audio_url: t.sessionAudio.audio_url,
      start_seconds: t.start_seconds,
      start_formatted: audioStorageService.formatSecondsToTimestamp(t.start_seconds),
      end_seconds: t.end_seconds
    }));

    res.json({ success: true, singer: singerName, count: items.length, audioBhajans: items });
  } catch (err) {
    console.error("getSingerAudioBhajans error:", err);
    res.status(500).json({ error: i18n.say(req, "srv.audio.singerFailed") });
  }
};
