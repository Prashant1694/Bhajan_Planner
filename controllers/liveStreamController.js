const BhajanSubmission = require("../models/BhajanSubmission");
const i18n = require("../services/i18n");
const MasterBhajan = require("../models/MasterBhajan");
const LiveStreamPreset = require("../models/LiveStreamPreset");
const SessionPermission = require("../models/SessionPermission");
const audioStorageService = require("../services/audioStorageService");
const liveStreamService = require("../services/liveStreamService");
const notificationService = require("../services/notificationService");
const notificationTexts = require("../services/notificationTexts");
const { getLocalDateStr } = require("../services/helpers");
const { recordAudit, isSuperAdmin } = require("../services/auditLog");
// Versioned console-settings / DAW-project formats shared with the browser (public/js, UMD).
const StudioSchema = require("../public/js/live-stream-schema");

// Presets always leave the server in the current, validated console format; older rows are upgraded on
// read. A preset saved by a newer app version is left out rather than mis-read.
function toPresetDto(row) {
  let raw = null;
  try {
    raw = JSON.parse(row.config_json);
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object") return null;
  const migrated = StudioSchema.migrateStudioConfig(raw);
  if (migrated.newerThanSupported) return null;
  return {
    id: `custom-${row.id}`,
    dbId: row.id,
    name: row.name,
    description: row.description || "Saved custom studio preset",
    isBuiltIn: false,
    config: migrated.config
  };
}

function buildPresetList(customRows) {
  const builtIn = liveStreamService.DEFAULT_PRESETS.map((p) =>
    Object.assign({}, p, { config: StudioSchema.normalizeStudioConfig(p.config) })
  );
  return [...builtIn, ...(customRows || []).map(toPresetDto).filter(Boolean)];
}

// Cloudflare publishing (validation, presign, multipart, SessionAudio publish) lives in the service.
const r2Upload = require("../services/r2UploadService");
const { serverFailed } = require("../services/errorResponse");
const { ipKey } = require("../middleware/security");

// Maps service results / UploadError to HTTP. Unexpected errors are logged and returned as 500.
async function respondWithUpload(res, label, fallbackMessage, work) {
  try {
    const result = await work();
    return res.json(Object.assign({ success: true }, result));
  } catch (err) {
    if (err instanceof r2Upload.UploadError) {
      return res.status(err.status).json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    console.error(`${label} error:`, err);
    return res.status(500).json({ success: false, error: (err && err.message) || fallbackMessage });
  }
}


async function loadSessionBhajansWithMasterIds(sessionDate) {
  if (!sessionDate) return [];
  const rows = await BhajanSubmission.findAll({
    where: { session_date: sessionDate },
    order: [["list_order", "ASC"], ["id", "ASC"]],
    raw: true
  });
  if (rows.length === 0) return [];

  const masters = await MasterBhajan.findAll({
    where: { is_active: true },
    attributes: ["id", "title"],
    raw: true
  });
  const masterMap = new Map();
  for (const m of masters) {
    const key = String(m.title || "").trim().toLowerCase();
    if (key && !masterMap.has(key)) {
      masterMap.set(key, m.id);
    }
  }

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    singer_name: r.singer_name,
    partner_name: r.partner_name || "",
    deity: r.deity || "",
    scale: r.scale || "",
    speed: r.speed || "",
    master_id: masterMap.get(String(r.title || "").trim().toLowerCase()) || null
  }));
}

async function resolveDefaultSessionDate() {
  const todayStr = getLocalDateStr();
  const todayCount = await BhajanSubmission.count({ where: { session_date: todayStr } });
  if (todayCount > 0) return todayStr;

  const latest = await BhajanSubmission.findOne({
    order: [["session_date", "DESC"]],
    attributes: ["session_date"],
    raw: true
  });
  return latest && latest.session_date ? latest.session_date : todayStr;
}

exports.showStudio = async (req, res) => {
  try {
    const sessionDate = req.query.date || (await resolveDefaultSessionDate());
    const [bhajans, customPresetRows] = await Promise.all([
      loadSessionBhajansWithMasterIds(sessionDate),
      LiveStreamPreset.findAll({ order: [["name", "ASC"]], raw: true })
    ]);

    const presetList = buildPresetList(customPresetRows);
    // The stream's title from its session (release plan S4.9: it was "Thursday Evening Bhajan Satsang" for a
    // festival on a Sunday too).
    const permission = await SessionPermission.findByPk(sessionDate, { raw: true }).catch(() => null);
    const weekday = /^\d{4}-\d{2}-\d{2}$/.test(String(sessionDate))
      ? new Date(`${sessionDate}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" })
      : "";
    const defaultTitle = (permission && permission.description
      ? permission.description
      : `${weekday ? `${weekday} ` : ""}Bhajan Satsang`
    ).slice(0, 120);

    res.render("admin-live-stream", {
      pageTitle: "Live Stream Broadcast Studio | Bhajan Planner",
      page: "live-stream",
      pageCSS: "live-stream-studio.css",
      // the studio stylesheet changes with its markup: its own revision keeps a cached copy from pairing with new markup
      pageCSSRev: "studio-ui-24",
      sessionDate,
      defaultTitle,
      scheduledBhajans: bhajans,
      presets: presetList,
      streamState: liveStreamService.getPublicState(),
      // Replacing a session's published recording is for super admins (audit P2.8): Publish says so up front.
      canReplaceRecording: isSuperAdmin(req),
      r2Status: {
        configured: audioStorageService.isCloudflareConfigured(),
        bucketName: process.env.CLOUDFLARE_R2_BUCKET_NAME || "",
        publicUrlConfigured: Boolean(process.env.CLOUDFLARE_R2_PUBLIC_URL)
      }
    });
  } catch (error) {
    console.error("Failed to render Live Stream Studio:", error);
    serverFailed(req, res, error, "load the Live Studio");
  }
};

exports.getSessionBhajans = async (req, res) => {
  try {
    const sessionDate = (req.query.date || "").trim() || (await resolveDefaultSessionDate());
    const bhajans = await loadSessionBhajansWithMasterIds(sessionDate);
    res.json({ success: true, sessionDate, bhajans });
  } catch (error) {
    console.error("getSessionBhajans error:", error);
    res.status(500).json({ error: "Failed to load session bhajans." });
  }
};

exports.startBroadcast = async (req, res) => {
  try {
    const {
      title,
      session_date,
      bitrate_kbps,
      access_mode,
      notify_devotees,
      resume_token
    } = req.body || {};
    // The studio's earlier token: resume that stream (after a restart of the app, or a long drop) instead
    // of starting a new one (audit P3.3).
    const resumeToken = typeof resume_token === "string" && /^[a-f0-9]{64}$/.test(resume_token) ? resume_token : null;

    const cleanDate = session_date && /^\d{4}-\d{2}-\d{2}$/.test(String(session_date).trim())
      ? String(session_date).trim()
      : getLocalDateStr();

    const adminName = req.session?.admin?.displayName || req.session?.admin?.username || "Admin";
    const result = await liveStreamService.startStream({
      title: title || `Live Bhajan Session (${cleanDate})`,
      sessionDate: cleanDate,
      bitrateKbps: Number(bitrate_kbps) || 128,
      accessMode: access_mode === "singers_only" ? "singers_only" : "public",
      adminId: req.session?.adminUserId || req.session?.admin?.id || null,
      adminName,
      resumeToken
    });

    let pushSummary = null;
    // A resumed stream was announced when it started. The push waits for the hall's audio to flow, and goes once
    // per session date: a stream started again that evening (after a dropped connection, a mistaken End) does not
    // announce itself a second time (release plan S4.3).
    if (!result.resumed && (notify_devotees === true || notify_devotees === "true")) {
      const streamTitle = result.stream.title;
      const streamId = result.stream.streamId;
      const announceDate = result.stream.sessionDate || cleanDate;
      liveStreamService.whenAudioFlows(async () => {
        try {
          await notificationService.createAndBroadcast({
            type: "live_stream",
            // In each singer's language (multilingual module L8); the stream's title as it was typed.
            texts: notificationTexts.inEveryLanguage((tr) => ({
              title: tr.t("srv.push.live.title"),
              body: tr.t("srv.push.live.body", { title: streamTitle })
            })),
            link: "/?live=1",
            eventKey: `live_stream:${announceDate}`,
            metadata: { streamId },
            // A phone that comes online hours later would announce a stream that has ended.
            ttlSeconds: 3 * 60 * 60
          });
        } catch (pushErr) {
          console.warn("Live stream push broadcast failed (continuing stream):", pushErr.message);
        }
      });
      pushSummary = { waitingForAudio: true };
    }

    res.json({
      success: true,
      ingestToken: result.ingestToken,
      wsPath: "/ws/live-stream/ingest",
      stream: result.stream,
      resumed: Boolean(result.resumed),
      pushSummary
    });
  } catch (error) {
    if (error instanceof liveStreamService.LiveStreamError) {
      return res.status(error.status).json({ success: false, error: error.message, code: error.code });
    }
    console.error("startBroadcast error:", error);
    res.status(500).json({ error: "Failed to start live broadcast." });
  }
};

exports.stopBroadcast = async (req, res) => {
  try {
    const stream = await liveStreamService.stopStream();
    res.json({ success: true, stream });
  } catch (error) {
    console.error("stopBroadcast error:", error);
    res.status(500).json({ error: "Failed to stop live broadcast." });
  }
};

exports.setNowSinging = async (req, res) => {
  try {
    const state = liveStreamService.getPublicState();
    if (!state.isLive) {
      return res.status(409).json({ error: "Start a live broadcast before setting Now Singing." });
    }

    const { submission_id, title, singer_name, master_id, clear } = req.body || {};
    let resolvedTitle = title;
    let resolvedSinger = singer_name;
    let resolvedMasterId = master_id;

    if (!clear && submission_id && !resolvedTitle) {
      const sub = await BhajanSubmission.findByPk(Number(submission_id), { raw: true });
      if (sub) {
        resolvedTitle = sub.title;
        resolvedSinger = sub.singer_name;
      }
    }

    if (!clear && resolvedTitle && !resolvedMasterId) {
      const masters = await MasterBhajan.findAll({
        where: { is_active: true },
        attributes: ["id", "title"],
        raw: true
      });
      const match = masters.find(
        (m) => String(m.title || "").trim().toLowerCase() === String(resolvedTitle).trim().toLowerCase()
      );
      if (match) resolvedMasterId = match.id;
    }

    const nowSinging = await liveStreamService.updateNowSinging({
      submissionId: submission_id,
      title: resolvedTitle,
      singerName: resolvedSinger,
      masterId: resolvedMasterId,
      clear: Boolean(clear)
    });

    res.json({
      success: true,
      nowSinging,
      stream: liveStreamService.getPublicState()
    });
  } catch (error) {
    console.error("setNowSinging error:", error);
    res.status(500).json({ error: "Failed to update Now Singing." });
  }
};

exports.listPresets = async (req, res) => {
  try {
    const customRows = await LiveStreamPreset.findAll({
      order: [["name", "ASC"]],
      raw: true
    });

    res.json({
      success: true,
      presets: buildPresetList(customRows)
    });
  } catch (error) {
    console.error("listPresets error:", error);
    res.status(500).json({ error: "Failed to load EQ presets." });
  }
};

exports.savePreset = async (req, res) => {
  try {
    const rawName = String(req.body?.name || "").trim().slice(0, 80);
    const description = String(req.body?.description || "").trim().slice(0, 180);
    const config = req.body?.config;

    if (!rawName) {
      return res.status(400).json({ error: "Preset name is required." });
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return res.status(400).json({ error: "Valid preset audio configuration is required." });
    }
    if (Buffer.byteLength(JSON.stringify(config), "utf8") > StudioSchema.STUDIO_CONFIG_MAX_BYTES) {
      return res.status(413).json({ error: "Preset configuration is too large." });
    }
    const migratedConfig = StudioSchema.migrateStudioConfig(config);
    if (migratedConfig.newerThanSupported) {
      return res.status(400).json({ error: StudioSchema.newerVersionMessage("preset", migratedConfig.fromVersion) });
    }
    // Stored values are validated: a bad number can never reach the live DSP from a preset.
    const cleanConfig = migratedConfig.config;
    const serialized = JSON.stringify(cleanConfig);
    const adminId = req.session?.adminUserId || req.session?.admin?.id || null;
    const now = new Date();

    const existing = await LiveStreamPreset.findOne({ where: { name: rawName } });
    let record;
    if (existing) {
      await existing.update({
        description: description || existing.description,
        config_json: serialized,
        created_by_admin_id: adminId,
        updated_at: now
      });
      record = existing;
    } else {
      record = await LiveStreamPreset.create({
        name: rawName,
        description: description || "Saved custom studio preset",
        config_json: serialized,
        created_by_admin_id: adminId,
        created_at: now,
        updated_at: now
      });
    }

    res.json({
      success: true,
      preset: {
        id: `custom-${record.id}`,
        dbId: record.id,
        name: record.name,
        description: record.description,
        isBuiltIn: false,
        config: cleanConfig
      }
    });
  } catch (error) {
    console.error("savePreset error:", error);
    res.status(500).json({ error: "Failed to save EQ preset." });
  }
};

exports.deletePreset = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid preset ID." });
    }
    const deleted = await LiveStreamPreset.destroy({ where: { id } });
    if (!deleted) {
      return res.status(404).json({ error: "Preset not found." });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("deletePreset error:", error);
    res.status(500).json({ error: "Failed to delete EQ preset." });
  }
};

exports.getStatus = (req, res) => {
  const status = liveStreamService.getPublicState();
  const isAuthenticated = Boolean(req.session?.singer?.id || req.session?.admin);
  const canListen = status.accessMode !== "singers_only" || isAuthenticated;
  res.setHeader("Cache-Control", "no-store");
  // Which admin is broadcasting is for admins (audit P2.15).
  const { startedByName, ...publicStatus } = status;
  res.json({
    ...publicStatus,
    ...(req.session?.admin ? { startedByName } : {}),
    canListen
  });
};

// Too many connections from one address, or in all (audit P3.4): the client tries again later.
function tooManyListeners(req, res) {
  res.setHeader("Retry-After", "30");
  return res.status(503).json({ error: i18n.say(req, "srv.live.full"), code: "too_many_listeners" });
}

exports.subscribeEvents = (req, res) => {
  const address = ipKey(req);
  if (!liveStreamService.canAccept("events", address)) return tooManyListeners(req, res);
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }
  liveStreamService.addSseClient(req, res, { address });
};

// icy-name carries the stream title for players that show it. HTTP header values must be printable
// ASCII: Node throws on "–", Gujarati or Devanagari, which turned every listener's request into a 500.
function icyName(title) {
  const ascii = String(title || "")
    .normalize("NFKD")
    .replace(/[‐-―−]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-:|,.]+|[\s\-:|,.]+$/g, "")
    .slice(0, 120)
    .trim();
  return ascii || "Live Bhajan Stream";
}
exports.icyName = icyName;

exports.streamAudio = (req, res) => {
  const status = liveStreamService.getPublicState();
  if (!status.isLive) {
    return res.status(404).json({ error: i18n.say(req, "srv.live.none") });
  }

  const isAuthenticated = Boolean(req.session?.singer?.id || req.session?.admin);
  if (status.accessMode === "singers_only" && !isAuthenticated) {
    return res.status(401).json({
      error: i18n.say(req, "srv.live.signIn")
    });
  }
  const address = ipKey(req);
  if (!liveStreamService.canAccept("audio", address)) return tooManyListeners(req, res);

  res.status(200);
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("icy-name", icyName(status.title));
  res.setHeader("icy-br", String(status.bitrateKbps || 128));
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  // lid: the player's listener id, so its next answer continues where this one ends (audit P3.4).
  liveStreamService.addAudioListener(req, res, { address, lid: typeof req.query.lid === "string" ? req.query.lid : null });
};

exports.getR2Status = (req, res) => {
  res.json({
    configured: audioStorageService.isCloudflareConfigured(),
    bucketName: process.env.CLOUDFLARE_R2_BUCKET_NAME || "",
    publicUrlConfigured: Boolean(process.env.CLOUDFLARE_R2_PUBLIC_URL)
  });
};

// Only a super admin may replace a session's published recording (audit P2.8).
function uploadCtx(req) {
  return { ip: req.ip, canReplace: isSuperAdmin(req) };
}

exports.r2InitUpload = (req, res) =>
  respondWithUpload(res, "r2InitUpload", "Failed to initialize Cloudflare R2 upload.", () =>
    r2Upload.initUpload(req.body, uploadCtx(req))
  );

exports.r2CompleteUpload = (req, res) =>
  respondWithUpload(res, "r2CompleteUpload", "Failed to complete Cloudflare R2 upload.", () =>
    r2Upload.completeUpload(req.body, uploadCtx(req))
  );

exports.r2AbortUpload = async (req, res) => {
  await r2Upload.abortUpload(req.body).catch(() => { });
  return res.json({ success: true });
};

exports.r2PublishSession = (req, res) =>
  respondWithUpload(res, "r2PublishSession", "Failed to publish session recording.", async () => {
    const result = await r2Upload.publishSessionAudio(req.body, uploadCtx(req));
    if (!result.idempotentRetry) {
      const a = result.audio || {};
      await recordAudit(
        req,
        result.replaced ? "RECORDING_REPLACE" : "RECORDING_PUBLISH",
        `session ${a.session_date}`,
        `"${a.title}" ${a.storage_key || a.audio_url}${result.pushSummary ? " (devotees notified)" : ""}`
      );
    }
    return result;
  });

exports.r2PresignUpload = (req, res) =>
  respondWithUpload(res, "r2PresignUpload", "Failed to generate direct R2 upload URL.", () =>
    r2Upload.presignUploadFor(req.body, uploadCtx(req))
  );
