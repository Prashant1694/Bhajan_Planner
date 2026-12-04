/**
 * Cloudflare R2 publishing for the final MP3 (the session as edited in the user's own DAW; split out of
 * live-stream-recorder.js, which keeps everything that stays on the SSD). Audio goes browser -> R2 directly
 * through presigned URLs; raw stems, the live stream copy and project files are refused before any network
 * call. Large files go up in parts, four at a time; with a journal (live-stream-session-journal.js) an
 * interrupted upload continues where it stopped. Failed uploads are queued for "Retry queued uploads" (only
 * small files are kept in IndexedDB; a larger one is chosen again).
 */
(function (rootScope, factory) {
  const api = factory(rootScope);
  if (rootScope && typeof rootScope === "object") {
    rootScope.LiveStudioR2Upload = api;
  }
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(
  typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : self),
  function (window) {
    "use strict";

    const CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
    const SINGLE_PUT_LIMIT_BYTES = 8 * 1024 * 1024;
    const PENDING_QUEUE_KEY = "bp_studio_pending_r2_uploads";

    async function computeSha256Hex(file) {
      try {
        if (!file || !window.crypto || !window.crypto.subtle) return null;
        const buf = await file.arrayBuffer();
        const digest = await window.crypto.subtle.digest("SHA-256", buf);
        return Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      } catch (_) {
        return null;
      }
    }

    const UPLOAD_BLOB_DB = "bp_studio_uploads_v1";
    const UPLOAD_BLOB_STORE = "upload_blobs";
    // The key shape the server accepts (services/r2UploadService.js UPLOAD_KEY).
    const STRUCTURED_KEY_PATTERN = /^recordings\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

    function buildStructuredR2Key(sessionDate, sessionUid, artifactName = "final-master.mp3") {
      const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(sessionDate || "").trim())
        ? String(sessionDate).trim()
        : new Date().toISOString().slice(0, 10);
      const cleanUid = String(sessionUid || `session-${cleanDate}`)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80) || `session-${cleanDate}`;
      const cleanArtifact = String(artifactName || "final-master.mp3")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 100) || "final-master.mp3";
      return `recordings/${cleanDate}/${cleanUid}/${cleanArtifact}`;
    }

    function openQueueDb() {
      return new Promise((resolve, reject) => {
        if (typeof window === "undefined" || !window.indexedDB) {
          reject(new Error("IndexedDB unavailable"));
          return;
        }
        const req = window.indexedDB.open(UPLOAD_BLOB_DB, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(UPLOAD_BLOB_STORE)) {
            db.createObjectStore(UPLOAD_BLOB_STORE, { keyPath: "storageKey" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
      });
    }

    async function saveQueuedBlob(storageKey, file, meta) {
      if (!storageKey || !file || typeof window === "undefined" || !window.indexedDB) return;
      try {
        const db = await openQueueDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(UPLOAD_BLOB_STORE, "readwrite");
          tx.objectStore(UPLOAD_BLOB_STORE).put({
            storageKey,
            blob: file,
            filename: file.name || meta?.filename || "recording.mp3",
            contentType: file.type || "audio/mpeg",
            meta: meta || {},
            updatedAt: new Date().toISOString()
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      } catch (_) { }
    }

    async function loadQueuedBlob(storageKey) {
      if (!storageKey || typeof window === "undefined" || !window.indexedDB) return null;
      try {
        const db = await openQueueDb();
        const rec = await new Promise((resolve, reject) => {
          const tx = db.transaction(UPLOAD_BLOB_STORE, "readonly");
          const req = tx.objectStore(UPLOAD_BLOB_STORE).get(storageKey);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        });
        db.close();
        return rec;
      } catch (_) {
        return null;
      }
    }

    async function deleteQueuedBlob(storageKey) {
      if (!storageKey || typeof window === "undefined" || !window.indexedDB) return;
      try {
        const db = await openQueueDb();
        await new Promise((resolve) => {
          const tx = db.transaction(UPLOAD_BLOB_STORE, "readwrite");
          tx.objectStore(UPLOAD_BLOB_STORE).delete(storageKey);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
        db.close();
      } catch (_) { }
    }

    function getPendingUploads() {
      try {
        return JSON.parse(window.localStorage.getItem(PENDING_QUEUE_KEY) || "[]");
      } catch (_) {
        return [];
      }
    }

    function queuePendingUpload(meta, file) {
      try {
        // A file that is in the session folder (or a large one) is reopened from the SSD on retry. Only a
        // small file with no other home is copied into the browser's storage (which lives on C:).
        const keepCopy = Boolean(file) && !file.lazy && !meta.fileRef && file.size <= MAX_QUEUED_BLOB_BYTES;
        const list = getPendingUploads().filter((x) => x.storageKey !== meta.storageKey);
        list.push({ ...meta, blobKept: keepCopy, queuedAt: new Date().toISOString() });
        window.localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(list));
        if (keepCopy) {
          saveQueuedBlob(meta.storageKey, file, meta);
        }
      } catch (_) { }
    }

    function removePendingUpload(storageKey) {
      try {
        const list = getPendingUploads().filter((x) => x.storageKey !== storageKey);
        window.localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(list));
        deleteQueuedBlob(storageKey);
      } catch (_) { }
    }

    // ---- Cloudflare R2 upload: the final audio only ------------------------------------------------
    // Raw stems, the live stream copy and project files never leave the laptop. Audio bytes go straight
    // from the browser to R2 through presigned URLs; Railway only signs URLs and stores DB rows.
    // Multipart uploads need the bucket CORS policy to allow PUT from this origin and expose "ETag".
    const FINAL_ARTIFACT_ROLE = "final_master";
    const NON_FINAL_NAME_PATTERN =
      /(^|[_\-\s.])(dry|raw|stems?)([_\-\s.]|$)|ch[12]_(vocals|instruments)|live[_-]?ref(erence)?|\.parts/i;
    const FINAL_AUDIO_EXT_PATTERN = /\.(mp3|wav|flac|m4a|aac|opus|ogg)$/i;
    const AUDIO_CONTENT_TYPES = {
      mp3: "audio/mpeg",
      wav: "audio/wav",
      flac: "audio/flac",
      m4a: "audio/mp4",
      aac: "audio/aac",
      opus: "audio/ogg",
      ogg: "audio/ogg"
    };

    function assertFinalAudioUpload(file, artifactRole) {
      if (artifactRole && artifactRole !== FINAL_ARTIFACT_ROLE) {
        throw new Error("Only the final edited recording can be uploaded to Cloudflare R2.");
      }
      const name = String((file && file.name) || "");
      if (NON_FINAL_NAME_PATTERN.test(name)) {
        throw new Error(
          `"${name}" looks like a raw stem or the live stream copy. Those stay on the SSD. ` +
          "Export the final mix from your DAW and choose that file (or give it a name without \"raw\", \"dry\" or \"stem\")."
        );
      }
      if (name && !FINAL_AUDIO_EXT_PATTERN.test(name)) {
        throw new Error(`"${name}" is not a supported audio format for publishing.`);
      }
    }

    function resolveAudioContentType(file) {
      const m = String((file && file.name) || "").toLowerCase().match(FINAL_AUDIO_EXT_PATTERN);
      const ext = m ? m[1] : "mp3";
      return (file && file.type) || AUDIO_CONTENT_TYPES[ext] || "audio/mpeg";
    }

    async function postStudioJson(url, body, csrfToken) {
      const res = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(body)
      });
      let data = {};
      try {
        data = await res.json();
      } catch (_) { }
      if (!res.ok || !data.success) {
        const err = new Error(data.error || `Request failed (${res.status})`);
        err.status = res.status;
        // A refused request (logged out, invalid key, too many requests) will not succeed by retrying now.
        if (res.status >= 400 && res.status < 500 && res.status !== 408) err.fatal = true;
        throw err;
      }
      return data;
    }

    // A PUT that has not finished in this time is aborted and sent again: a stalled connection held every part
    // (and so the whole upload) for good (audit P7.12). Generous: 8 MB at 64 KB/s is 128 s.
    const PART_TIMEOUT_MIN_MS = 60 * 1000;
    const PART_MIN_BYTES_PER_SEC = 64 * 1024;
    function putTimeoutMs(bytes) {
      return Math.max(PART_TIMEOUT_MIN_MS, Math.round(((Number(bytes) || 0) / PART_MIN_BYTES_PER_SEC) * 1000));
    }

    // Cancel (audit P7.12): the parts already on R2 stay recorded in the session journal for the next Upload.
    function cancelledError() {
      const err = new Error("Upload cancelled.");
      err.cancelled = true;
      err.fatal = true;
      return err;
    }

    // A wait that a cancel cuts short.
    function pause(ms, signal) {
      if (!signal) return sleep(ms);
      if (signal.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const t = setTimeout(done, ms);
        function done() {
          clearTimeout(t);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done);
      });
    }

    // opts: { signal (cancel), timeoutMs (per attempt; by default from the size) }
    async function putDirectToR2(presignUrl, bodyBytes, contentType, attempts = 3, opts = {}) {
      const signal = opts.signal || null;
      const timeoutMs = Number(opts.timeoutMs) || putTimeoutMs(bodyBytes && bodyBytes.byteLength);
      let lastErr;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (signal && signal.aborted) throw cancelledError();
        const ctl = typeof AbortController === "function" ? new AbortController() : null;
        let timedOut = false;
        const timer = ctl ? setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs) : null;
        const onCancel = () => { if (ctl) ctl.abort(); };
        if (signal) signal.addEventListener("abort", onCancel);
        try {
          const res = await fetch(presignUrl, {
            method: "PUT",
            mode: "cors",
            headers: contentType ? { "Content-Type": contentType } : {},
            body: bodyBytes,
            signal: ctl ? ctl.signal : undefined
          });
          if (!res.ok) {
            const err = new Error(`Cloudflare R2 rejected the upload (${res.status}).`);
            err.status = res.status;
            // 404: the multipart upload no longer exists on R2 (finished, cancelled or expired).
            if (res.status === 404) {
              err.noSuchUpload = true;
              throw err;
            }
            throw err;
          }
          return res.headers.get("ETag") || res.headers.get("etag") || "";
        } catch (err) {
          if (signal && signal.aborted) throw cancelledError();
          if (err.noSuchUpload) throw err;
          if (timedOut) {
            lastErr = new Error(`A part of the upload made no progress for ${Math.round(timeoutMs / 1000)} s.`);
            lastErr.timedOut = true;
          } else {
            lastErr = err;
          }
          if (attempt < attempts) {
            await pause(attempt * 800, signal);
          }
        } finally {
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onCancel);
        }
      }
      if (lastErr && lastErr.name === "TypeError") {
        const err = new Error(
          "Could not reach Cloudflare R2 directly. Check the internet connection and the bucket CORS policy " +
          "(allow PUT from this site, expose the ETag header)."
        );
        err.network = true;
        throw err;
      }
      throw lastErr;
    }

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // While the laptop is offline, wait (up to maxMs) instead of failing part after part.
    async function waitForNetwork(maxMs) {
      if (typeof navigator === "undefined" || navigator.onLine !== false) return;
      const until = Date.now() + maxMs;
      while (navigator.onLine === false && Date.now() < until) await sleep(1000);
    }

    const PART_CONCURRENCY = 4;
    const STALL_LIMIT_MS = 5 * 60 * 1000; // no part finished for this long: pause the upload
    const MAX_QUEUED_BLOB_BYTES = 256 * 1024 * 1024; // larger files are not copied into the browser's storage
    const HASH_SLICE_BYTES = 8 * 1024 * 1024;

    /**
     * SHA-256 of a file without loading it whole (a two-hour WAV master is 2 GB): the bridge hashes files in
     * its folder where they lie; any other file is read in 8 MB slices into an incremental hash.
     */
    async function computeFileSha256(file, onProgress) {
      if (!file) return null;
      if (typeof file.sha256 === "function") {
        try {
          const res = await file.sha256();
          if (res && res.sha256) return res.sha256;
        } catch (_) { }
      }
      const Containers = window && window.LiveStreamContainers;
      if (Containers && typeof Containers.createSha256 === "function" && typeof file.slice === "function") {
        const h = Containers.createSha256();
        for (let off = 0; off < file.size; off += HASH_SLICE_BYTES) {
          const end = Math.min(file.size, off + HASH_SLICE_BYTES);
          h.update(new Uint8Array(await file.slice(off, end).arrayBuffer()));
          if (typeof onProgress === "function") onProgress(end / file.size);
        }
        return h.digestHex();
      }
      return file.size <= 512 * 1024 * 1024 ? computeSha256Hex(file) : null;
    }

    /**
     * Sends the parts not yet on R2, `concurrency` at a time. A part that fails is retried (a dropped
     * connection is waited out) until no part has finished for STALL_LIMIT_MS; then the upload pauses with
     * the finished parts kept. Returns the completed part list for upload-complete.
     */
    async function uploadParts(o) {
      const { file, key, uploadId, partSize, totalParts, sessionDate, contentType, csrfToken, emit } = o;
      const signal = o.signal || null;
      const stallLimitMs = Number(o.stallLimitMs) || STALL_LIMIT_MS;
      const retryBaseMs = o.retryBaseMs == null ? 1000 : Number(o.retryBaseMs);
      const done = new Map((o.done || []).map((p) => [Number(p.n), p.etag]));
      const partBytes = (n) => Math.max(0, Math.min(file.size, n * partSize) - (n - 1) * partSize);
      const queue = [];
      for (let n = 1; n <= totalParts; n++) if (!done.has(n)) queue.push(n);
      let bytesDone = 0;
      done.forEach((_, n) => { bytesDone += partBytes(n); });
      let failure = null;
      let lastProgressAt = Date.now();
      const mb = (b) => (b / (1024 * 1024)).toFixed(1);
      const report = () => emit({
        stage: "uploading",
        pct: Math.max(6, Math.round(6 + (bytesDone / Math.max(1, file.size)) * 86)),
        message: `Uploading directly to Cloudflare R2: ${done.size} of ${totalParts} parts (${mb(bytesDone)} of ${mb(file.size)} MB)...`,
        partsDone: done.size,
        totalParts
      });

      async function worker() {
        while (!failure && queue.length) {
          if (signal && signal.aborted) {
            failure = cancelledError();
            return;
          }
          const n = queue.shift();
          const start = (n - 1) * partSize;
          const end = Math.min(file.size, start + partSize);
          for (let attempt = 1; ; attempt++) {
            try {
              const ps = await postStudioJson("/api/admin/live-stream/r2/presign", {
                key,
                session_date: sessionDate,
                uploadId,
                partNumber: n,
                content_type: contentType,
                content_length: end - start, // signed into the URL: the part cannot be larger
                artifact_role: FINAL_ARTIFACT_ROLE
              }, csrfToken);
              const etag = await putDirectToR2(ps.url, await file.slice(start, end).arrayBuffer(), null, 3, { signal, timeoutMs: o.partTimeoutMs });
              if (!etag) {
                const err = new Error('Cloudflare R2 did not expose the ETag header. Add "ETag" to ExposeHeaders in the bucket CORS policy.');
                err.fatal = true;
                throw err;
              }
              done.set(n, etag);
              bytesDone += end - start;
              lastProgressAt = Date.now();
              if (typeof o.onPart === "function") await o.onPart(n, etag);
              report();
              break;
            } catch (err) {
              if (failure) return;
              if (err.fatal || err.noSuchUpload || Date.now() - lastProgressAt > stallLimitMs) {
                failure = err;
                return;
              }
              await waitForNetwork(stallLimitMs);
              await pause(Math.min(15 * retryBaseMs, retryBaseMs * attempt), signal);
              if (signal && signal.aborted) {
                failure = failure || cancelledError();
                return;
              }
            }
          }
        }
      }

      report();
      const workers = Math.max(1, Math.min(Number(o.concurrency) || PART_CONCURRENCY, queue.length || 1));
      await Promise.all(Array.from({ length: workers }, worker));
      if (failure) {
        failure.partsDone = done.size;
        failure.totalParts = totalParts;
        throw failure;
      }
      return Array.from(done.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([n, etag]) => ({ PartNumber: n, ETag: etag }));
    }

    /**
     * Uploads the final master straight to R2 and publishes it. With `journal` (the session journal, see
     * live-stream-session-journal.js) the upload survives a dropped connection or a page reload: the upload id
     * and every finished part are recorded, and the next press of Upload continues with the parts already
     * sent. journal: { resumable(file) -> upload|null, uploaded(file) -> { key, url }|null, started(info),
     * part(n, etag), completed({ url }), direct(info), dropped(reason) } (every member optional).
     * fileRef: { sessionDate, sessionUid, name } lets a queued retry reopen the file from the session folder
     * instead of keeping a copy of it in the browser.
     */
    async function uploadFileToR2AndPublish({
      file,
      sessionDate,
      sessionUid,
      title,
      storageKey,
      durationSeconds,
      timestamps = [],
      clearTimestamps = false,
      isPublished = true,
      notifyDevotees = true,
      artifactRole = FINAL_ARTIFACT_ROLE,
      csrfToken,
      onProgress,
      journal = null,
      concurrency = PART_CONCURRENCY,
      checksumSha256 = null,
      fileRef = null,
      stallLimitMs = STALL_LIMIT_MS,
      retryBaseMs = 1000,
      signal = null,
      partTimeoutMs = 0
    }) {
      if (!file) throw new Error("No audio file selected to upload.");
      assertFinalAudioUpload(file, artifactRole);

      const emit = (info) => {
        if (typeof onProgress === "function") onProgress(info);
      };
      const j = journal || {};
      const contentType = resolveAudioContentType(file);
      const extMatch = String(file.name || "").toLowerCase().match(FINAL_AUDIO_EXT_PATTERN);
      const defaultArtifact = `final-master.${extMatch ? extMatch[1] : "mp3"}`;
      // The server takes recordings/<this session's date>/<project>/<file> only (audit P2.18): an older key
      // (a queued upload from before, or one typed in the old style) is rebuilt in that shape.
      const keyFits =
        typeof storageKey === "string" &&
        STRUCTURED_KEY_PATTERN.test(storageKey) &&
        storageKey.startsWith(`recordings/${String(sessionDate || "").trim()}/`);
      const targetStorageKey = keyFits ? storageKey : buildStructuredR2Key(sessionDate, sessionUid, defaultArtifact);

      const queuePayload = {
        sessionDate,
        sessionUid,
        title,
        storageKey: targetStorageKey,
        durationSeconds,
        timestamps,
        clearTimestamps,
        isPublished,
        notifyDevotees,
        artifactRole: FINAL_ARTIFACT_ROLE,
        filename: file.name,
        size: file.size,
        fileRef: fileRef || null
      };

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        queuePendingUpload(queuePayload, file);
        throw new Error("Offline: nothing was sent. Reconnect and press Upload & publish again.");
      }

      emit({ stage: "checksum", pct: 1, message: "Computing the file's checksum..." });
      const checksum = checksumSha256 || (await computeFileSha256(file, (frac) =>
        emit({ stage: "checksum", pct: 1 + Math.round(frac * 3), message: `Computing the file's checksum... ${Math.round(frac * 100)}%` })
      ));
      const fileInfo = { name: file.name, bytes: file.size, sha256: checksum };

      let cleanKey = targetStorageKey;
      let finalUrl = "";
      let uploadId = "";
      try {
        const already = typeof j.uploaded === "function" ? j.uploaded(fileInfo) : null;
        if (already && already.url && already.key === targetStorageKey) {
          // Uploaded before, the publish did not finish: publish without sending the file again.
          cleanKey = already.key;
          finalUrl = already.url;
          emit({ stage: "publishing", pct: 92, message: "The file is already on Cloudflare R2; publishing it..." });
        } else if (file.size <= SINGLE_PUT_LIMIT_BYTES) {
          emit({ stage: "initializing", pct: 4, message: "Requesting Cloudflare R2 upload authorization..." });
          const ps = await postStudioJson("/api/admin/live-stream/r2/presign", {
            key: targetStorageKey,
            session_date: sessionDate,
            session_id: sessionUid,
            content_type: contentType,
            content_length: file.size, // signed into the URL: the upload cannot be larger
            artifact_role: FINAL_ARTIFACT_ROLE
          }, csrfToken);
          emit({ stage: "uploading", pct: 35, message: "Uploading directly from this laptop to Cloudflare R2..." });
          await putDirectToR2(ps.url, await file.arrayBuffer(), contentType, 3, { signal, timeoutMs: partTimeoutMs });
          cleanKey = ps.key;
          finalUrl = ps.publicUrl;
          if (typeof j.direct === "function") {
            await j.direct({ key: cleanKey, url: finalUrl, file: file.name, fileBytes: file.size, fileSha256: checksum, contentType });
          }
        } else {
          let resume = typeof j.resumable === "function" ? j.resumable(fileInfo) : null;
          if (resume && resume.key !== targetStorageKey) {
            if (typeof j.dropped === "function") await j.dropped("The upload destination changed.");
            resume = null;
          }
          for (let round = 0; ; round++) {
            let partSize = CHUNK_SIZE_BYTES;
            let totalParts;
            let doneParts = [];
            if (resume) {
              cleanKey = resume.key;
              uploadId = resume.uploadId;
              partSize = resume.partSize;
              totalParts = resume.totalParts;
              doneParts = resume.parts || [];
              emit({
                stage: "resuming",
                pct: 5,
                message: `Continuing the upload: ${doneParts.length} of ${totalParts} parts are already on Cloudflare R2.`
              });
            } else {
              emit({ stage: "initializing", pct: 4, message: "Requesting Cloudflare R2 upload authorization..." });
              const init = await postStudioJson("/api/admin/live-stream/r2/upload-init", {
                key: targetStorageKey,
                session_date: sessionDate,
                content_type: contentType,
                artifact_role: FINAL_ARTIFACT_ROLE
              }, csrfToken);
              cleanKey = init.key;
              uploadId = init.uploadId || "";
              if (!uploadId) throw new Error("Cloudflare R2 did not return a multipart upload id.");
              totalParts = Math.ceil(file.size / partSize);
              if (typeof j.started === "function") {
                await j.started({ key: cleanKey, uploadId, partSize, totalParts, file: file.name, fileBytes: file.size, fileSha256: checksum, contentType });
              }
            }
            let completedParts;
            try {
              completedParts = await uploadParts({
                file,
                key: cleanKey,
                uploadId,
                partSize,
                totalParts,
                done: doneParts,
                sessionDate,
                contentType,
                csrfToken,
                concurrency,
                emit,
                stallLimitMs,
                retryBaseMs,
                signal,
                partTimeoutMs,
                onPart: typeof j.part === "function" ? (n, etag) => j.part(n, etag) : null
              });
            } catch (err) {
              // R2 no longer has this upload (it expires after some days): start it once more from the beginning.
              if (err.noSuchUpload && resume && round === 0) {
                if (typeof j.dropped === "function") await j.dropped("Cloudflare R2 no longer had the unfinished upload.");
                resume = null;
                uploadId = "";
                continue;
              }
              throw err;
            }
            emit({ stage: "completing", pct: 94, message: "Finalizing multipart upload in Cloudflare R2..." });
            const comp = await postStudioJson("/api/admin/live-stream/r2/upload-complete", {
              key: cleanKey,
              uploadId,
              parts: completedParts
            }, csrfToken);
            finalUrl = comp.publicUrl;
            if (typeof j.completed === "function") await j.completed({ url: finalUrl });
            break;
          }
        }
      } catch (err) {
        if (uploadId && !journal) {
          // Without a journal nothing could continue this upload later: cancel it on R2.
          postStudioJson("/api/admin/live-stream/r2/upload-abort", { key: cleanKey, uploadId }, csrfToken).catch(() => { });
        }
        // A cancelled upload is not put on the retry queue: it was stopped on purpose (Upload continues it).
        if (!err.cancelled) queuePendingUpload({ ...queuePayload, storageKey: cleanKey }, file);
        if (uploadId && journal && err.totalParts) {
          err.message += ` The upload is paused with ${err.partsDone} of ${err.totalParts} parts sent; press Upload again to continue.`;
        }
        throw err;
      }

      emit({ stage: "publishing", pct: 98, message: "Linking session audio to the bhajan plan and timestamps..." });
      let pubData;
      try {
        pubData = await postStudioJson("/api/admin/live-stream/r2/publish", {
          session_date: sessionDate,
          title,
          storage_key: cleanKey,
          audio_url: finalUrl,
          duration_seconds: durationSeconds,
          file_size_bytes: file.size,
          checksum_sha256: checksum,
          is_published: isPublished,
          notify_devotees: notifyDevotees,
          artifact_role: FINAL_ARTIFACT_ROLE,
          timestamps,
          // A new file's markers replace the old ones, also when it has none (they would point into another edit).
          clear_timestamps: Boolean(clearTimestamps)
        }, csrfToken);
      } catch (err) {
        queuePendingUpload({ ...queuePayload, storageKey: cleanKey }, file);
        throw err;
      }

      removePendingUpload(cleanKey);
      removePendingUpload(targetStorageKey);
      emit({ stage: "done", pct: 100, message: "Uploaded to Cloudflare R2 and published to Bhajan Planner.", directToR2: true });
      return Object.assign({}, pubData, { storageKey: cleanKey, audioUrl: finalUrl, checksumSha256: checksum });
    }

    // Cancels an unfinished multipart upload on R2 (one a newer file made obsolete).
    async function abortMultipartUpload({ key, uploadId, csrfToken }) {
      if (!key || !uploadId) return false;
      await postStudioJson("/api/admin/live-stream/r2/upload-abort", { key, uploadId }, csrfToken);
      return true;
    }

    /**
     * Retries queued uploads. resolveFile(item) may return the file from the session folder (items queued
     * without a copy); journalFor(item) may return the session's journal adapter so the retry continues.
     */
    async function retryPendingUploads({ csrfToken, onProgress, resolveFile, journalFor } = {}) {
      const queue = getPendingUploads();
      const results = [];
      for (const item of queue) {
        if (item.artifactRole && item.artifactRole !== FINAL_ARTIFACT_ROLE) {
          // Older builds could queue raw stems / live reference uploads. Drop them: they stay on the SSD.
          removePendingUpload(item.storageKey);
          results.push({ storageKey: item.storageKey, skipped: true, reason: "Not a final master (kept on SSD only)" });
          continue;
        }
        let fileObj = null;
        if (typeof resolveFile === "function") {
          try {
            fileObj = await resolveFile(item);
          } catch (_) {
            fileObj = null;
          }
        }
        if (!fileObj) {
          const stored = await loadQueuedBlob(item.storageKey);
          if (stored && stored.blob) {
            fileObj = stored.blob instanceof File
              ? stored.blob
              : new File([stored.blob], stored.filename || item.filename || "final-master.mp3", {
                type: stored.contentType || "audio/mpeg"
              });
          }
        }
        if (!fileObj) {
          results.push({ storageKey: item.storageKey, skipped: true, reason: "File not found (open the session or pick the file again)" });
          continue;
        }
        try {
          const pubRes = await uploadFileToR2AndPublish({
            file: fileObj,
            sessionDate: item.sessionDate,
            sessionUid: item.sessionUid,
            title: item.title,
            storageKey: item.storageKey,
            durationSeconds: item.durationSeconds || 0,
            timestamps: item.timestamps || [],
            clearTimestamps: Boolean(item.clearTimestamps),
            isPublished: item.isPublished !== false,
            notifyDevotees: Boolean(item.notifyDevotees),
            csrfToken,
            onProgress,
            fileRef: item.fileRef || null,
            journal: typeof journalFor === "function" ? await journalFor(item) : null
          });
          results.push({ storageKey: item.storageKey, success: true, response: pubRes });
        } catch (err) {
          results.push({ storageKey: item.storageKey, success: false, error: err.message });
        }
      }
      return results;
    }

    return {
      FINAL_ARTIFACT_ROLE,
      PART_CONCURRENCY,
      computeSha256Hex,
      computeFileSha256,
      buildStructuredR2Key,
      getPendingUploads,
      assertFinalAudioUpload,
      uploadFileToR2AndPublish,
      abortMultipartUpload,
      retryPendingUploads
    };
  });
