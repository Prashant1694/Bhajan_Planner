const BhajanSubmission = require("../models/BhajanSubmission");
const MasterBhajan = require("../models/MasterBhajan");
const LiveStreamPreset = require("../models/LiveStreamPreset");
const StudioProject = require("../models/StudioProject");
const audioStorageService = require("../services/audioStorageService");
const liveStreamService = require("../services/liveStreamService");
const notificationService = require("../services/notificationService");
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

    res.render("admin-live-stream", {
      pageTitle: "Live Stream Broadcast Studio | Bhajan Planner",
      page: "live-stream",
      pageCSS: "live-stream-studio.css",
      // the studio stylesheet changes with its markup: its own revision keeps a cached copy from pairing with new markup
      pageCSSRev: "studio-ui-14",
      sessionDate,
      scheduledBhajans: bhajans,
      presets: presetList,
      streamState: liveStreamService.getPublicState(),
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
      bitrateKbps: Number(bitrate_kbps) || 320,
      accessMode: access_mode === "singers_only" ? "singers_only" : "public",
      adminId: req.session?.adminUserId || req.session?.admin?.id || null,
      adminName,
      resumeToken
    });

    let pushSummary = null;
    // A resumed stream was announced when it started.
    if (!result.resumed && (notify_devotees === true || notify_devotees === "true")) {
      try {
        const pushRes = await notificationService.createAndBroadcast({
          type: "live_stream",
          title: "Live Bhajan Stream Started",
          body: `${result.stream.title} is now streaming live in high quality. Tap to listen.`,
          link: "/?live=1",
          eventKey: `live_stream:${result.stream.streamId}:${Date.now()}`,
          metadata: { streamId: result.stream.streamId },
          // A phone that comes online hours later would announce a stream that has ended.
          ttlSeconds: 3 * 60 * 60
        });
        pushSummary = pushRes.pushSummary || null;
      } catch (pushErr) {
        console.warn("Live stream push broadcast failed (continuing stream):", pushErr.message);
      }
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
function tooManyListeners(res) {
  res.setHeader("Retry-After", "30");
  return res.status(503).json({ error: "Too many listeners right now. Please try again in a moment.", code: "too_many_listeners" });
}

exports.subscribeEvents = (req, res) => {
  const address = ipKey(req);
  if (!liveStreamService.canAccept("events", address)) return tooManyListeners(res);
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
    return res.status(404).json({ error: "No live stream is currently active." });
  }

  const isAuthenticated = Boolean(req.session?.singer?.id || req.session?.admin);
  if (status.accessMode === "singers_only" && !isAuthenticated) {
    return res.status(401).json({
      error: "This live stream is restricted to signed-in singers. Please sign in via Singer Hub."
    });
  }
  const address = ipKey(req);
  if (!liveStreamService.canAccept("audio", address)) return tooManyListeners(res);

  res.status(200);
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("icy-name", icyName(status.title));
  res.setHeader("icy-br", String(status.bitrateKbps || 320));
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

exports.listStudioProjects = async (req, res) => {
  try {
    const rows = await StudioProject.findAll({
      order: [["updated_at", "DESC"]],
      limit: 50,
      raw: true
    });
    const projects = rows.map((r) => ({
      id: r.id,
      project_uid: r.project_uid,
      session_date: r.session_date,
      title: r.title,
      sample_rate: r.sample_rate,
      bit_depth: r.bit_depth,
      channel_config: r.channel_config,
      duration_seconds: r.duration_seconds,
      publication_status: r.publication_status,
      updated_at: r.updated_at
    }));
    res.json({ success: true, projects });
  } catch (err) {
    console.error("listStudioProjects error:", err);
    res.status(500).json({ success: false, error: "Failed to list studio projects." });
  }
};

exports.getStudioProject = async (req, res) => {
  try {
    const param = String(req.params.idOrDate || "").trim();
    if (!param) return res.status(400).json({ success: false, error: "Project ID or date required." });

    let row = null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(param)) {
      row = await StudioProject.findOne({
        where: { session_date: param },
        order: [["updated_at", "DESC"]],
        raw: true
      });
    } else if (/^\d+$/.test(param)) {
      row = await StudioProject.findByPk(Number(param), { raw: true });
    } else {
      row = await StudioProject.findOne({ where: { project_uid: param }, raw: true });
    }

    if (!row) {
      return res.status(404).json({ success: false, error: "Studio project not found." });
    }

    let manifest = null;
    try {
      manifest = JSON.parse(row.project_state_json);
    } catch {
      manifest = null;
    }
    if (manifest) {
      const migratedRow = StudioSchema.migrateDawProject(manifest);
      // A newer-format project is returned untouched; the DAW refuses it with a clear message.
      if (!migratedRow.newerThanSupported && migratedRow.manifest) manifest = migratedRow.manifest;
    }

    return res.json({
      success: true,
      project: {
        id: row.id,
        project_uid: row.project_uid,
        session_date: row.session_date,
        title: row.title,
        sample_rate: row.sample_rate,
        bit_depth: row.bit_depth,
        channel_config: row.channel_config,
        duration_seconds: row.duration_seconds,
        publication_status: row.publication_status,
        checksum_sha256: row.checksum_sha256,
        local_files: row.local_files_json ? JSON.parse(row.local_files_json) : {},
        r2_keys: row.r2_keys_json ? JSON.parse(row.r2_keys_json) : {},
        manifest
      }
    });
  } catch (err) {
    console.error("getStudioProject error:", err);
    return res.status(500).json({ success: false, error: "Failed to load studio project." });
  }
};

exports.saveStudioProject = async (req, res) => {
  try {
    const body = req.body || {};
    const incomingManifest = body.manifest || body;
    const migratedProject = StudioSchema.migrateDawProject(incomingManifest);
    if (migratedProject.newerThanSupported) {
      return res.status(400).json({
        success: false,
        error: StudioSchema.newerVersionMessage("project", migratedProject.fromVersion)
      });
    }
    const manifest = migratedProject.manifest || incomingManifest;
    const rawDate = String(body.session_date || body.sessionDate || manifest.sessionDate || getLocalDateStr()).trim();
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : getLocalDateStr();
    const projectUid = String(body.project_uid || body.projectUid || manifest.projectUid || `proj-${cleanDate}`).trim().slice(0, 96);
    const title = String(body.title || manifest.title || `Bhajan Session – ${cleanDate}`).trim().slice(0, 160);
    const sampleRate = parseInt(body.sample_rate || body.sampleRate || manifest.sampleRate || 48000, 10) || 48000;
    const rawBitDepth = body.bit_depth || body.bitDepth || manifest.bitDepth || 24;
    const validation = audioStorageService.validateSessionManifest(Object.assign({}, manifest, {
      session_date: cleanDate,
      project_uid: projectUid,
      sample_rate: sampleRate,
      bit_depth: Number(rawBitDepth),
      duration_seconds: Number(body.duration_seconds ?? body.durationSeconds ?? manifest.durationSeconds ?? 0)
    }));
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        error: validation.errors.join(" "),
        errors: validation.errors
      });
    }
    const bitDepth = [16, 24, 32].includes(Number(rawBitDepth)) ? Number(rawBitDepth) : 24;
    const channelConfig = String(body.channel_config || body.channelConfig || manifest.channelConfig || "dual_mono_split").slice(0, 64);
    const durationSeconds = Math.max(0, Number(body.duration_seconds ?? body.durationSeconds ?? manifest.durationSeconds ?? 0) || 0);
    const pubStatus = String(body.publication_status || body.publicationStatus || manifest.publicationStatus || "draft").slice(0, 32);
    const checksum = (body.checksum_sha256 || body.checksumSha256)
      ? String(body.checksum_sha256 || body.checksumSha256).trim().slice(0, 64)
      : null;
    const now = new Date();

    const existing = await StudioProject.findOne({ where: { project_uid: projectUid } });
    let existingR2Keys = {};
    if (existing && existing.r2_keys_json) {
      try {
        existingR2Keys = JSON.parse(existing.r2_keys_json) || {};
      } catch {
        existingR2Keys = {};
      }
    }
    const incomingR2Keys = body.r2_keys || body.r2Keys || manifest.r2Keys || {};
    const mergedR2Keys = Object.assign({}, existingR2Keys, incomingR2Keys);
    if (!Array.isArray(incomingR2Keys.revisions) && Array.isArray(existingR2Keys.revisions)) {
      mergedR2Keys.revisions = existingR2Keys.revisions;
    }

    const payload = {
      project_uid: projectUid,
      session_date: cleanDate,
      title,
      sample_rate: Math.max(8000, sampleRate),
      bit_depth: bitDepth,
      channel_config: channelConfig,
      duration_seconds: durationSeconds,
      local_files_json: JSON.stringify(body.local_files || body.localFiles || manifest.localFiles || {}),
      r2_keys_json: JSON.stringify(mergedR2Keys),
      project_state_json: JSON.stringify(manifest),
      publication_status: pubStatus,
      checksum_sha256: checksum,
      updated_at: now
    };

    let saved;
    if (existing) {
      await existing.update(payload);
      saved = existing;
    } else {
      saved = await StudioProject.create(Object.assign({ created_at: now }, payload));
    }

    return res.json({
      success: true,
      project: {
        id: saved.id,
        project_uid: saved.project_uid,
        session_date: saved.session_date,
        title: saved.title,
        publication_status: saved.publication_status,
        duration_seconds: saved.duration_seconds,
        updated_at: saved.updated_at
      },
      droppedPlugins: migratedProject.droppedPlugins
    });
  } catch (err) {
    console.error("saveStudioProject error:", err);
    return res.status(500).json({ success: false, error: "Failed to save studio project." });
  }
};

exports.deleteStudioProject = async (req, res) => {
  try {
    const param = String(req.params.id || "").trim();
    if (!param) {
      return res.status(400).json({ success: false, error: "Invalid project ID." });
    }
    const where = /^\d+$/.test(param) ? { id: Number(param) } : { project_uid: param };
    const project = await StudioProject.findOne({ where, attributes: ["id", "project_uid", "session_date", "title"] });
    const deleted = project ? await StudioProject.destroy({ where: { id: project.id } }) : 0;
    if (!deleted) {
      return res.status(404).json({ success: false, error: "Project not found." });
    }
    await recordAudit(req, "STUDIO_PROJECT_DELETE", `project ${project.project_uid}`, `"${project.title}" (session ${project.session_date})`);
    return res.json({ success: true });
  } catch (err) {
    console.error("deleteStudioProject error:", err);
    return res.status(500).json({ success: false, error: "Failed to delete studio project." });
  }
};
