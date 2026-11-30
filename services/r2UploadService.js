/**
 * Cloudflare R2 publishing for the Live Studio: final rendered masters only.
 * The server never receives audio bytes. It validates requests, signs direct-upload URLs, drives multipart
 * uploads and records the published SessionAudio + bhajan timestamps for the session date. Controller
 * handlers only map HTTP to these functions (controllers/liveStreamController.js).
 */
const sequelize = require("../config/database");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
const StudioProject = require("../models/StudioProject");
const ActivityLog = require("../models/ActivityLog");
const audioStorageService = require("./audioStorageService");
const notificationService = require("./notificationService");
const { safeRedirect } = require("./securityHelpers");

class UploadError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

// Only the final rendered master may go to Cloudflare R2. Raw stems, the live stream copy and project
// files stay on the operator's SSD. Audio bytes go browser -> R2 directly; this server only signs URLs.
const FINAL_ARTIFACT_ROLE = "final_master";
const FINAL_AUDIO_KEY_PATTERN = /\.(mp3|wav|flac|m4a|aac|opus|ogg)$/i;
const NON_FINAL_KEY_PATTERN =
  /(^|[_\-\s.])(dry|raw|stems?)([_\-\s.]|$)|ch[12]_(vocals|instruments)|live[_-]?ref(erence)?|\.parts/i;

// Everything this app publishes lives under recordings/<date>/...; nothing else in the bucket is writable.
const KEY_PREFIX = "recordings/";
const MAX_PARTS = 10000;
const MAX_FILE_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_TIMESTAMPS = 500;
const UPLOAD_ID_PATTERN = /^[A-Za-z0-9+/=._~-]{1,1024}$/;
const SAFE_AUDIO_URL = /^https?:\/\/[^\s"'<>]+$/i;

const GENERIC_SINGER = "samiti singer";

function normalizeBhajanText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Links a timestamp to the bhajan plan of its session date when the editor typed the title instead of
 * picking it: exact title first, then a title the typed text uniquely starts (or is started by). When the
 * same bhajan is planned twice, the singer decides, then plan order. Returns the plan row or null.
 */
function createPlanMatcher(planRows) {
  const rows = (planRows || []).map((r) => ({ row: r, title: normalizeBhajanText(r.title), singer: normalizeBhajanText(r.singer_name) }));
  const used = new Set();
  function pick(candidates, singer) {
    if (candidates.length === 0) return null;
    const bySinger = singer && singer !== GENERIC_SINGER ? candidates.filter((c) => c.singer === singer) : [];
    const pool = bySinger.length ? bySinger : candidates;
    const chosen = pool.find((c) => !used.has(c.row.id)) || pool[0];
    used.add(chosen.row.id);
    return chosen.row;
  }
  return {
    claim(id) {
      used.add(id);
    },
    match(title, singerName) {
      const t = normalizeBhajanText(title);
      if (!t) return null;
      const singer = normalizeBhajanText(singerName);
      const exact = rows.filter((c) => c.title === t);
      if (exact.length) return pick(exact, singer);
      if (t.length < 6) return null;
      const prefix = rows.filter((c) => c.title.startsWith(t) || t.startsWith(c.title));
      const titles = new Set(prefix.map((c) => c.title));
      return titles.size === 1 ? pick(prefix, singer) : null;
    }
  };
}

function rejectNonFinalUpload({ key, contentType, artifactRole }) {
  if (!String(key || "").startsWith(KEY_PREFIX)) {
    return `Uploads must go under ${KEY_PREFIX} in the bucket.`;
  }
  if (artifactRole != null && artifactRole !== "" && String(artifactRole) !== FINAL_ARTIFACT_ROLE) {
    return "Only the final rendered master can be uploaded to Cloudflare R2.";
  }
  const base = String(key || "").split("/").pop();
  if (!FINAL_AUDIO_KEY_PATTERN.test(base)) {
    return "Upload key must be an audio file (mp3, wav, flac, m4a, aac, opus or ogg).";
  }
  if (NON_FINAL_KEY_PATTERN.test(base)) {
    return "Raw stems and the live stream copy stay on the SSD and cannot be uploaded.";
  }
  if (contentType != null && contentType !== "" && !/^audio\//i.test(String(contentType))) {
    return "Only audio content can be uploaded.";
  }
  return null;
}

// Replacing a session's published recording is for super admins (audit P2.8). The studio uploads a
// re-render to the same key, so the upload itself (not only the publish) is where it is replaced.
async function refuseReplacingPublished(cleanKey, ctx) {
  if (ctx && ctx.canReplace) return;
  const published = await SessionAudio.findOne({ where: { storage_key: cleanKey }, attributes: ["id", "session_date"] });
  if (published) {
    throw new UploadError(
      403,
      `This file is the published recording of ${published.session_date}. Only a super admin can replace it.`
    );
  }
}

// Upload keys (audit P2.18): recordings/<session date>/<project>/<file>, as the studio builds them, and
// nothing else. Another date's folder, a ".." or an odd name is refused (a ".." key used to be rewritten
// silently, and any recordings/... key was taken).
const UPLOAD_KEY = /^recordings\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;

function uploadKey(rawKey, sessionDate) {
  const key = String(rawKey || "").trim();
  const match = key.match(UPLOAD_KEY);
  if (!match || key.includes("..")) {
    throw new UploadError(400, "Uploads go to recordings/<session date>/<project>/<file> in the bucket.");
  }
  if (sessionDate && match[1] !== String(sessionDate).trim()) {
    throw new UploadError(400, "The upload is not in its session date's folder.");
  }
  return key;
}

// One signed PUT carries a whole small file or one part (the studio sends 8 MB): its exact size is
// signed into the URL, so it cannot carry more (audit P2.18).
const MAX_SIGNED_PUT_BYTES = 64 * 1024 * 1024;

// An audio address the plan may link to: the bucket's public address, or a path on this site. No control
// character, space or backslash anywhere (a browser drops a tab, so "/\t/evil.example" became
// "//evil.example"), and a path must still be this site once resolved (the redirect check).
function isAllowedAudioUrl(url) {
  const value = String(url || "").trim();
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 32 || code === 127 || ch === "\\") return false;
  }
  if (value.startsWith("/")) return safeRedirect(value, null) === value;
  const base = String(process.env.CLOUDFLARE_R2_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  return Boolean(base) && value.startsWith(`${base}/`) && !value.includes("..");
}

function requireConfigured() {
  if (!audioStorageService.isCloudflareConfigured()) {
    throw new UploadError(503, "Cloudflare R2 credentials are not configured in environment.");
  }
}

function validateUploadId(uploadId) {
  if (!UPLOAD_ID_PATTERN.test(String(uploadId || ""))) {
    throw new UploadError(400, "Invalid multipart upload id.");
  }
}

function validatePartNumber(partNumber) {
  const n = Number(partNumber);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) {
    throw new UploadError(400, `Part number must be between 1 and ${MAX_PARTS}.`);
  }
  return n;
}

function validateCompletedParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_PARTS) {
    throw new UploadError(400, `Provide 1 to ${MAX_PARTS} uploaded parts.`);
  }
  let prev = 0;
  for (const part of parts) {
    const n = validatePartNumber(part && part.PartNumber);
    if (n <= prev) throw new UploadError(400, "Parts must be listed in ascending order without duplicates.");
    if (typeof part.ETag !== "string" || !part.ETag || part.ETag.length > 256) {
      throw new UploadError(400, `Part ${n} is missing its ETag.`);
    }
    prev = n;
  }
}

// Direct-to-R2 PUT URL for a single upload, or for one part of a multipart upload. (Signing is local:
// no request to R2.) The route uses presignUploadFor, which also applies the replace rule.
function presignUpload(input) {
  requireConfigured();
  const {
    key,
    session_date,
    session_id,
    artifact_type,
    uploadId,
    partNumber,
    method,
    content_type,
    content_length,
    artifact_role
  } = input || {};
  const rawKey = key || audioStorageService.buildSessionObjectKey({
    sessionDate: session_date,
    sessionId: session_id,
    artifactType: artifact_type || "final-master.mp3"
  });
  const cleanKey = uploadKey(rawKey, session_date);
  if (method && String(method).toUpperCase() !== "PUT") {
    throw new UploadError(400, "Only PUT upload URLs can be issued.");
  }
  const rejection = rejectNonFinalUpload({ key: cleanKey, contentType: content_type, artifactRole: artifact_role });
  if (rejection) throw new UploadError(400, rejection);
  const queryParams = {};
  const isPart = uploadId != null || partNumber != null;
  if (isPart) {
    validateUploadId(uploadId);
    queryParams.uploadId = String(uploadId);
    queryParams.partNumber = String(validatePartNumber(partNumber));
  }
  const length = Number(content_length);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_SIGNED_PUT_BYTES) {
    throw new UploadError(400, "Give the exact size (content_length) of what is uploaded: at most 64 MB per request.");
  }
  // The size, and for a whole file its audio type, are part of the signature: R2 refuses anything else.
  const signedHeaders = { "content-length": String(length) };
  if (!isPart) {
    const type = String(content_type || "").trim();
    if (!/^audio\/[A-Za-z0-9.+-]{1,40}$/.test(type)) {
      throw new UploadError(400, "Only audio content can be uploaded.");
    }
    signedHeaders["content-type"] = type;
  }
  const presigned = audioStorageService.createPresignedR2Url({
    method: "PUT",
    key: cleanKey,
    queryParams,
    signedHeaders,
    expiresIn: 3600
  });
  return {
    url: presigned.url,
    method: presigned.method,
    key: presigned.key,
    publicUrl: presigned.publicUrl,
    expiresIn: presigned.expiresIn
  };
}

// The signed URL is handed out only if it does not replace a published recording (or ctx allows it).
async function presignUploadFor(input, ctx) {
  const signed = presignUpload(input);
  await refuseReplacingPublished(signed.key, ctx);
  return signed;
}

async function initUpload(input, ctx) {
  requireConfigured();
  const { key, session_date, content_type, single_part, artifact_role } = input || {};
  const cleanKey = uploadKey(key, session_date);
  const contentType = String(content_type || "audio/mpeg").trim() || "audio/mpeg";
  const rejection = rejectNonFinalUpload({ key: cleanKey, contentType, artifactRole: artifact_role });
  if (rejection) throw new UploadError(400, rejection);
  await refuseReplacingPublished(cleanKey, ctx);
  if (single_part === true || single_part === "true") {
    return { mode: "single", key: cleanKey };
  }
  const init = await audioStorageService.initMultipartUpload({ key: cleanKey, contentType });
  return { mode: "multipart", uploadId: init.uploadId, key: init.key };
}

async function completeUpload(input, ctx) {
  const { key, uploadId, parts } = input || {};
  const cleanKey = uploadKey(key);
  const rejection = rejectNonFinalUpload({ key: cleanKey });
  if (rejection) throw new UploadError(400, rejection);
  validateUploadId(uploadId);
  validateCompletedParts(parts);
  await refuseReplacingPublished(cleanKey, ctx);
  let completed;
  try {
    completed = await audioStorageService.completeMultipartUpload({ key: cleanKey, uploadId, parts });
  } catch (err) {
    if (err && err.code === "no_such_upload") throw new UploadError(409, err.message, "no_such_upload");
    throw err;
  }
  return {
    key: completed.key,
    publicUrl: completed.publicUrl,
    etag: completed.etag,
    ...(completed.alreadyCompleted ? { alreadyCompleted: true } : {})
  };
}

// Best effort: an abort that fails leaves an incomplete upload that R2 lifecycle rules clean up.
async function abortUpload(input) {
  const { key, uploadId } = input || {};
  if (!UPLOAD_ID_PATTERN.test(String(uploadId || ""))) return;
  const cleanKey = audioStorageService.sanitizeR2StorageKey(key);
  await audioStorageService.abortMultipartUpload({ key: cleanKey, uploadId });
}

/**
 * Records a published final master for a session date: upserts SessionAudio (idempotent on retry),
 * replaces / preserves the bhajan timestamps (linked to the plan by submission_id), keeps the StudioProject
 * revision history, logs the activity and optionally notifies devotees.
 */
async function publishSessionAudio(input, ctx) {
  const {
    session_date,
    title,
    storage_key,
    audio_url,
    duration_seconds,
    file_size_bytes,
    is_published,
    notify_devotees,
    timestamps,
    clear_timestamps,
    project_uid,
    checksum_sha256,
    artifact_role,
    r2_keys
  } = input || {};

  const cleanDate = session_date ? String(session_date).trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    throw new UploadError(400, "Valid session_date (YYYY-MM-DD) is required.");
  }

  if (audio_url != null && audio_url !== "" && !SAFE_AUDIO_URL.test(String(audio_url).trim())) {
    throw new UploadError(400, "audio_url must be an absolute http(s) URL.");
  }
  if (audio_url != null && audio_url !== "" && !isAllowedAudioUrl(audio_url)) {
    throw new UploadError(400, "The recording's address must be in this site's Cloudflare R2 bucket.");
  }
  if (storage_key != null && /\.\.|\\/.test(String(storage_key))) {
    throw new UploadError(400, "Invalid storage key.");
  }
  if (Array.isArray(timestamps) && timestamps.length > MAX_TIMESTAMPS) {
    throw new UploadError(400, `At most ${MAX_TIMESTAMPS} bhajan timestamps can be published per session.`);
  }
  if (file_size_bytes != null && Number(file_size_bytes) > MAX_FILE_BYTES) {
    throw new UploadError(400, "file_size_bytes exceeds the 8 GB limit for a session master.");
  }

  const cleanKey = storage_key ? audioStorageService.sanitizeR2StorageKey(storage_key, cleanDate) : null;
  const resolvedUrl =
    (audio_url && String(audio_url).trim()) ||
    (cleanKey ? audioStorageService.getPublicUrlForKey(cleanKey) : "");

  if (!resolvedUrl && !cleanKey) {
    throw new UploadError(400, "audio_url or storage_key is required.");
  }

  const cleanTitle =
    (title && String(title).trim().slice(0, 140)) || `Session Recording – ${cleanDate}`;
  const cleanDuration = Math.max(0, parseInt(duration_seconds, 10) || 0);
  const cleanSize = file_size_bytes != null ? Math.max(0, parseInt(file_size_bytes, 10) || 0) : null;
  const publishedFlag = typeof is_published === "boolean" ? is_published : true;
  if (artifact_role && String(artifact_role) !== FINAL_ARTIFACT_ROLE) {
    throw new UploadError(400, "Only the final rendered master can be published. Raw stems and the live stream copy stay on the SSD.");
  }
  if (cleanKey) {
    const rejection = rejectNonFinalUpload({ key: cleanKey });
    if (rejection) {
      throw new UploadError(400, rejection);
    }
  }
  if (!resolvedUrl) {
    throw new UploadError(
      503,
      "The bucket's public address (CLOUDFLARE_R2_PUBLIC_URL) is not set on the server, so the recording would have no working link. Set it, then publish again.",
      "no_public_url"
    );
  }
  const role = FINAL_ARTIFACT_ROLE;
  const cleanChecksum = checksum_sha256 ? String(checksum_sha256).trim().slice(0, 64) : null;

  // One transaction: the recording's row and its bhajan timestamps change together or not at all (a
  // failure between deleting the old timestamps and writing the new ones left none, audit P3.6). The
  // write lock it takes also stops two publishes of one date from both creating a row.
  const outcome = await sequelize.transaction(async (transaction) => {
    const existingBefore = await SessionAudio.findOne({ where: { session_date: cleanDate }, transaction });
    if (existingBefore && existingBefore.audio_url && existingBefore.audio_url !== resolvedUrl && !(ctx && ctx.canReplace)) {
      throw new UploadError(403, "This session already has a published recording. Only a super admin can replace it.");
    }
    const idempotentRetry = Boolean(
      existingBefore &&
      cleanKey &&
      existingBefore.storage_key === cleanKey &&
      existingBefore.audio_url === resolvedUrl &&
      existingBefore.title === cleanTitle &&
      (cleanDuration === 0 || existingBefore.duration_seconds === cleanDuration) &&
      (cleanSize == null || existingBefore.file_size_bytes === cleanSize)
    );

    const [audio, created] = await SessionAudio.findOrCreate({
      where: { session_date: cleanDate },
      defaults: {
        session_date: cleanDate,
        title: cleanTitle,
        audio_url: resolvedUrl,
        storage_key: cleanKey,
        duration_seconds: cleanDuration,
        file_size_bytes: cleanSize,
        is_published: publishedFlag
      },
      transaction
    });

    if (!created) {
      audio.title = cleanTitle;
      audio.audio_url = resolvedUrl;
      audio.storage_key = cleanKey;
      if (cleanDuration > 0) audio.duration_seconds = cleanDuration;
      if (cleanSize != null && cleanSize > 0) audio.file_size_bytes = cleanSize;
      audio.is_published = publishedFlag;
      await audio.save({ transaction });
    }

    let createdTimestamps = [];
    let preservedTimestamps = false;
    const hasIncomingTimestamps = Array.isArray(timestamps) && timestamps.length > 0;
    const shouldClearTimestamps = clear_timestamps === true || clear_timestamps === "true";

    if (hasIncomingTimestamps || shouldClearTimestamps) {
      await SessionAudioTimestamp.destroy({ where: { session_audio_id: audio.id }, transaction });
      const rows = [];
      const seenKeys = new Map();
      const inputList = Array.isArray(timestamps) ? timestamps : [];
      // The plan of this session date: timestamps link to these rows (by id, or by title when typed in the DAW).
      const planRows = await BhajanSubmission.findAll({
        where: { session_date: cleanDate },
        attributes: ["id", "title", "singer_name", "deity", "list_order"],
        order: [["list_order", "ASC"], ["id", "ASC"]],
        raw: true,
        transaction
      });
      const planById = new Map(planRows.map((r) => [Number(r.id), r]));
      const planMatcher = createPlanMatcher(planRows);
      const startOf = (t) =>
        audioStorageService.parseTimestampToSeconds(t.start_timestamp != null ? t.start_timestamp : t.start_seconds);
      // Explicit ids are claimed first so a typed title never takes a bhajan another marker already picked.
      for (const t of inputList) {
        const id = t && t.submission_id ? parseInt(t.submission_id, 10) : 0;
        if (planById.has(id)) planMatcher.claim(id);
      }
      const resolvedPlan = new Map();
      inputList
        .map((t, idx) => ({ t, idx }))
        .filter(({ t }) => t && t.bhajan_title)
        .sort((a, b) => startOf(a.t) - startOf(b.t))
        .forEach(({ t, idx }) => {
          const id = t.submission_id ? parseInt(t.submission_id, 10) : 0;
          resolvedPlan.set(idx, planById.get(id) || planMatcher.match(t.bhajan_title, t.singer_name));
        });

      for (let i = 0; i < inputList.length; i++) {
        const t = inputList[i];
        if (!t || !t.bhajan_title) continue;
        const bhajanTitle = String(t.bhajan_title).trim().slice(0, 140);
        if (!bhajanTitle) continue;
        const startSec = startOf(t);
        const explicitEnd = t.end_timestamp != null || t.end_seconds != null
          ? audioStorageService.parseTimestampToSeconds(t.end_timestamp != null ? t.end_timestamp : t.end_seconds)
          : null;
        const planRow = resolvedPlan.get(i) || null;
        const typedSinger = String(t.singer_name || "").trim();
        const singer =
          typedSinger && typedSinger.toLowerCase() !== GENERIC_SINGER
            ? typedSinger
            : (planRow && planRow.singer_name) || typedSinger || "Samiti Singer";
        const dedupKey = `${bhajanTitle.toLowerCase()}::${startSec}`;
        const row = {
          session_audio_id: audio.id,
          submission_id: planRow ? Number(planRow.id) : null,
          bhajan_title: bhajanTitle,
          singer_name: String(singer).trim().slice(0, 100),
          deity: t.deity ? String(t.deity).trim().slice(0, 60) : (planRow && planRow.deity) || null,
          start_seconds: startSec,
          end_seconds: explicitEnd,
          order_index: typeof t.order_index === "number" ? t.order_index : i
        };
        if (seenKeys.has(dedupKey)) {
          const idx = seenKeys.get(dedupKey);
          rows[idx] = Object.assign({}, rows[idx], row, {
            submission_id: row.submission_id || rows[idx].submission_id
          });
        } else {
          seenKeys.set(dedupKey, rows.length);
          rows.push(row);
        }
      }
      rows.sort((a, b) => a.start_seconds - b.start_seconds);
      for (let i = 0; i < rows.length; i++) {
        rows[i].order_index = i;
        if (rows[i].end_seconds == null) {
          if (i + 1 < rows.length && rows[i + 1].start_seconds > rows[i].start_seconds) {
            rows[i].end_seconds = rows[i + 1].start_seconds;
          } else if (cleanDuration > rows[i].start_seconds) {
            rows[i].end_seconds = cleanDuration;
          }
        }
      }
      if (rows.length > 0) {
        createdTimestamps = await SessionAudioTimestamp.bulkCreate(rows, { transaction });
      }
    } else {
      const existingRows = await SessionAudioTimestamp.findAll({
        where: { session_audio_id: audio.id },
        order: [["order_index", "ASC"], ["start_seconds", "ASC"]],
        transaction
      });
      if (existingRows.length > 0) {
        preservedTimestamps = true;
        const lastRow = existingRows[existingRows.length - 1];
        if (lastRow && lastRow.end_seconds == null && cleanDuration > lastRow.start_seconds) {
          lastRow.end_seconds = cleanDuration;
          await lastRow.save({ transaction }).catch(() => { });
        }
        createdTimestamps = existingRows;
      }
    }

    return { existingBefore, audio, idempotentRetry, createdTimestamps, preservedTimestamps };
  });
  const { existingBefore, audio, idempotentRetry, createdTimestamps, preservedTimestamps } = outcome;

  let revisionsCount = 0;
  if (project_uid) {
    const cleanUid = String(project_uid).trim();
    const linkedProj = await StudioProject.findOne({ where: { project_uid: cleanUid } }).catch(() => null);
    if (linkedProj) {
      let existingKeys = {};
      try {
        existingKeys = linkedProj.r2_keys_json ? JSON.parse(linkedProj.r2_keys_json) : {};
      } catch {
        existingKeys = {};
      }
      const mergedKeys = Object.assign(
        {},
        existingKeys,
        r2_keys && typeof r2_keys === "object" ? r2_keys : {}
      );
      if (cleanKey) {
        if (role === "live_ref") mergedKeys.live_ref_key = cleanKey;
        else if (role === "final_master") mergedKeys.final_master_key = cleanKey;
        mergedKeys.latest_key = cleanKey;
        mergedKeys.latest_url = resolvedUrl;
      }
      const prevRevisions = Array.isArray(mergedKeys.revisions) ? mergedKeys.revisions : [];
      const revSig = `${role}::${cleanKey || resolvedUrl}::${cleanChecksum || ""}`;
      const alreadyRecorded = prevRevisions.some(
        (r) => `${r.artifact_role || ""}::${r.key || r.url || ""}::${r.checksum_sha256 || ""}` === revSig
      );
      if (!alreadyRecorded) {
        prevRevisions.push({
          artifact_role: role,
          key: cleanKey,
          url: resolvedUrl,
          duration_seconds: cleanDuration,
          file_size_bytes: cleanSize,
          checksum_sha256: cleanChecksum,
          published_at: new Date().toISOString()
        });
      }
      mergedKeys.revisions = prevRevisions.slice(-25);
      revisionsCount = mergedKeys.revisions.length;

      const projectUpdate = {
        publication_status: "published",
        title: cleanTitle,
        r2_keys_json: JSON.stringify(mergedKeys),
        updated_at: new Date()
      };
      if (cleanChecksum) projectUpdate.checksum_sha256 = cleanChecksum;
      await linkedProj.update(projectUpdate).catch(() => { });
    } else {
      await StudioProject.update(
        {
          publication_status: "published",
          updated_at: new Date()
        },
        { where: { project_uid: cleanUid } }
      ).catch(() => { });
    }
  }

  try {
    await ActivityLog.create({
      action: "LIVE_STUDIO_PUBLISH_AUDIO",
      user_type: "admin",
      section: "Live Stream Studio",
      // Required: without it the entry failed and was never written (audit P6.11).
      page_url: "/api/admin/live-stream/r2/publish",
      method: "POST",
      details: `Published Cloudflare R2 audio (${role}) for ${cleanDate} ("${cleanTitle}") with ${createdTimestamps.length} timestamps${cleanChecksum ? ` [sha256:${cleanChecksum.slice(0, 12)}]` : ""}${idempotentRetry ? " [idempotent]" : ""}`,
      session_id: cleanDate,
      ip_address: (ctx && ctx.ip) || "127.0.0.1"
    });
  } catch {
    // ignore activity log failure
  }

  let pushSummary = null;
  // A retry of a publish that went through notifies nobody again (audit P3.6).
  if (publishedFlag && !idempotentRetry && (notify_devotees === true || notify_devotees === "true")) {
    try {
      const pushRes = await notificationService.createAndBroadcast({
        type: "session_audio_published",
        title: "Devotional Session Audio Available",
        body: `The recorded audio for ${cleanDate} (${cleanTitle}) is now available in Live Plan & Archives.`,
        link: `/plan-view?session_date=${cleanDate}`,
        eventKey: `session_audio_${cleanDate}_${Date.now()}`,
        metadata: { session_date: cleanDate, audio_id: audio.id, title: audio.title }
      });
      pushSummary = pushRes.pushSummary || null;
    } catch (pushErr) {
      console.warn("Session audio push failed (audio still published):", pushErr.message);
    }
  }

  return {
    idempotentRetry,
    replaced: Boolean(existingBefore && existingBefore.audio_url && existingBefore.audio_url !== resolvedUrl),
    preservedTimestamps,
    revisionsCount,
    artifactRole: role,
    audio: {
      id: audio.id,
      session_date: audio.session_date,
      title: audio.title,
      audio_url: audio.audio_url,
      storage_key: audio.storage_key,
      duration_seconds: audio.duration_seconds,
      file_size_bytes: audio.file_size_bytes,
      is_published: audio.is_published
    },
    timestampCount: createdTimestamps.length,
    linkedTimestampCount: createdTimestamps.filter((t) => t.submission_id != null).length,
    pushSummary
  };
}

module.exports = {
  UploadError,
  FINAL_ARTIFACT_ROLE,
  KEY_PREFIX,
  MAX_PARTS,
  MAX_TIMESTAMPS,
  rejectNonFinalUpload,
  isAllowedAudioUrl,
  uploadKey,
  createPlanMatcher,
  normalizeBhajanText,
  presignUpload,
  presignUploadFor,
  initUpload,
  completeUpload,
  abortUpload,
  publishSessionAudio
};
