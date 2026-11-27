/**
 * Cloudflare R2 publishing for the final rendered master (split out of live-stream-recorder.js, which
 * keeps everything that stays on the SSD). Audio goes browser -> R2 directly through presigned URLs;
 * raw stems, the live stream copy and project files are refused before any network call. Offline or
 * failed uploads are queued (IndexedDB blob + localStorage entry) for "Retry Queued Uploads".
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
        const list = getPendingUploads().filter((x) => x.storageKey !== meta.storageKey);
        list.push({ ...meta, queuedAt: new Date().toISOString() });
        window.localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(list));
        if (file) {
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

    // ---- Cloudflare R2 upload: final rendered audio only -------------------------------------------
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
        throw new Error("Only the final rendered master can be uploaded to Cloudflare R2.");
      }
      const name = String((file && file.name) || "");
      if (NON_FINAL_NAME_PATTERN.test(name)) {
        throw new Error(
          `"${name}" looks like a raw stem or the live stream copy. Those stay on the SSD. ` +
          "Render the edited mix in the DAW and upload that."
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
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      return data;
    }

    async function putDirectToR2(presignUrl, bodyBytes, contentType, attempts = 3) {
      let lastErr;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const res = await fetch(presignUrl, {
            method: "PUT",
            mode: "cors",
            headers: contentType ? { "Content-Type": contentType } : {},
            body: bodyBytes
          });
          if (!res.ok) {
            throw new Error(`Cloudflare R2 rejected the upload (${res.status}).`);
          }
          return res.headers.get("ETag") || res.headers.get("etag") || "";
        } catch (err) {
          lastErr = err;
          if (attempt < attempts) {
            await new Promise((r) => setTimeout(r, attempt * 800));
          }
        }
      }
      if (lastErr && lastErr.name === "TypeError") {
        throw new Error(
          "Could not reach Cloudflare R2 directly. Check the internet connection and the bucket CORS policy " +
          "(allow PUT from this site, expose the ETag header)."
        );
      }
      throw lastErr;
    }

    async function uploadFileToR2AndPublish({
      file,
      sessionDate,
      sessionUid,
      title,
      storageKey,
      durationSeconds,
      timestamps = [],
      isPublished = true,
      notifyDevotees = true,
      artifactRole = FINAL_ARTIFACT_ROLE,
      r2Keys = null,
      csrfToken,
      onProgress
    }) {
      if (!file) throw new Error("No audio file selected to upload.");
      assertFinalAudioUpload(file, artifactRole);

      const emit = (info) => {
        if (typeof onProgress === "function") onProgress(info);
      };
      const contentType = resolveAudioContentType(file);
      const extMatch = String(file.name || "").toLowerCase().match(FINAL_AUDIO_EXT_PATTERN);
      const defaultArtifact = `final-master.${extMatch ? extMatch[1] : "mp3"}`;
      const targetStorageKey = storageKey || buildStructuredR2Key(sessionDate, sessionUid, defaultArtifact);

      const queuePayload = {
        sessionDate,
        sessionUid,
        title,
        storageKey: targetStorageKey,
        durationSeconds,
        timestamps,
        isPublished,
        notifyDevotees,
        artifactRole: FINAL_ARTIFACT_ROLE,
        r2Keys,
        filename: file.name,
        size: file.size
      };

      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        queuePendingUpload(queuePayload, file);
        throw new Error("Offline: the rendered file is kept locally. Reconnect and click Retry Queued Uploads.");
      }

      const checksumSha256 = await computeSha256Hex(file);
      emit({ stage: "initializing", pct: 4, message: "Requesting Cloudflare R2 upload authorization..." });

      let cleanKey = targetStorageKey;
      let finalUrl = "";
      let uploadId = "";
      try {
        if (file.size <= SINGLE_PUT_LIMIT_BYTES) {
          const ps = await postStudioJson("/api/admin/live-stream/r2/presign", {
            key: targetStorageKey,
            session_date: sessionDate,
            session_id: sessionUid,
            content_type: contentType,
            artifact_role: FINAL_ARTIFACT_ROLE
          }, csrfToken);
          emit({ stage: "uploading", pct: 35, message: "Uploading directly from this laptop to Cloudflare R2..." });
          await putDirectToR2(ps.url, await file.arrayBuffer(), contentType);
          cleanKey = ps.key;
          finalUrl = ps.publicUrl;
        } else {
          const init = await postStudioJson("/api/admin/live-stream/r2/upload-init", {
            key: targetStorageKey,
            session_date: sessionDate,
            content_type: contentType,
            artifact_role: FINAL_ARTIFACT_ROLE
          }, csrfToken);
          cleanKey = init.key;
          uploadId = init.uploadId || "";
          if (!uploadId) throw new Error("Cloudflare R2 did not return a multipart upload id.");

          const totalParts = Math.ceil(file.size / CHUNK_SIZE_BYTES);
          const completedParts = [];
          for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
            const start = (partNumber - 1) * CHUNK_SIZE_BYTES;
            const end = Math.min(file.size, start + CHUNK_SIZE_BYTES);
            emit({
              stage: "uploading",
              pct: Math.max(8, Math.round(((partNumber - 1) / totalParts) * 90)),
              message: `Uploading part ${partNumber} of ${totalParts} directly to Cloudflare R2...`
            });
            const ps = await postStudioJson("/api/admin/live-stream/r2/presign", {
              key: cleanKey,
              session_date: sessionDate,
              uploadId,
              partNumber,
              content_type: contentType,
              artifact_role: FINAL_ARTIFACT_ROLE
            }, csrfToken);
            const etag = await putDirectToR2(ps.url, await file.slice(start, end).arrayBuffer(), null);
            if (!etag) {
              throw new Error('Cloudflare R2 did not expose the ETag header. Add "ETag" to ExposeHeaders in the bucket CORS policy.');
            }
            completedParts.push({ PartNumber: partNumber, ETag: etag });
          }

          emit({ stage: "completing", pct: 94, message: "Finalizing multipart upload in Cloudflare R2..." });
          const comp = await postStudioJson("/api/admin/live-stream/r2/upload-complete", {
            key: cleanKey,
            uploadId,
            parts: completedParts
          }, csrfToken);
          finalUrl = comp.publicUrl;
        }
      } catch (err) {
        if (uploadId) {
          postStudioJson("/api/admin/live-stream/r2/upload-abort", { key: cleanKey, uploadId }, csrfToken).catch(() => { });
        }
        queuePendingUpload({ ...queuePayload, storageKey: cleanKey }, file);
        throw err;
      }

      emit({ stage: "publishing", pct: 98, message: "Linking session audio to the bhajan plan and timestamps..." });
      let pubData;
      try {
        pubData = await postStudioJson("/api/admin/live-stream/r2/publish", {
          session_date: sessionDate,
          project_uid: sessionUid || null,
          title,
          storage_key: cleanKey,
          audio_url: finalUrl,
          duration_seconds: durationSeconds,
          file_size_bytes: file.size,
          checksum_sha256: checksumSha256,
          is_published: isPublished,
          notify_devotees: notifyDevotees,
          artifact_role: FINAL_ARTIFACT_ROLE,
          r2_keys: Object.assign({}, r2Keys || {}),
          timestamps
        }, csrfToken);
      } catch (err) {
        queuePendingUpload({ ...queuePayload, storageKey: cleanKey }, file);
        throw err;
      }

      removePendingUpload(cleanKey);
      removePendingUpload(targetStorageKey);
      emit({ stage: "done", pct: 100, message: "Uploaded to Cloudflare R2 and published to Bhajan Planner.", directToR2: true });
      return pubData;
    }

    async function retryPendingUploads({ csrfToken, onProgress } = {}) {
      const queue = getPendingUploads();
      const results = [];
      for (const item of queue) {
        if (item.artifactRole && item.artifactRole !== FINAL_ARTIFACT_ROLE) {
          // Older builds could queue raw stems / live reference uploads. Drop them: they stay on the SSD.
          removePendingUpload(item.storageKey);
          results.push({ storageKey: item.storageKey, skipped: true, reason: "Not a final master (kept on SSD only)" });
          continue;
        }
        const stored = await loadQueuedBlob(item.storageKey);
        if (!stored || !stored.blob) {
          results.push({ storageKey: item.storageKey, skipped: true, reason: "Blob missing (pick file manually)" });
          continue;
        }
        try {
          const fileObj = stored.blob instanceof File
            ? stored.blob
            : new File([stored.blob], stored.filename || item.filename || "final-master.mp3", {
              type: stored.contentType || "audio/mpeg"
            });
          const pubRes = await uploadFileToR2AndPublish({
            file: fileObj,
            sessionDate: item.sessionDate,
            sessionUid: item.sessionUid,
            title: item.title,
            storageKey: item.storageKey,
            durationSeconds: item.durationSeconds || 0,
            timestamps: item.timestamps || [],
            isPublished: item.isPublished !== false,
            notifyDevotees: Boolean(item.notifyDevotees),
            r2Keys: item.r2Keys || null,
            csrfToken,
            onProgress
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
      computeSha256Hex,
      buildStructuredR2Key,
      getPendingUploads,
      assertFinalAudioUpload,
      uploadFileToR2AndPublish,
      retryPendingUploads
    };
  });
