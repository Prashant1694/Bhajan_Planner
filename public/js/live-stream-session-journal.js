/**
 * The session journal: `session-journal.json` in a session's folder on the SSD. A small record of what has
 * happened to a recording on its way to publication: the stems checked, the live console settings it was
 * recorded with, the DAW project saved, the final render (format, checksum, loudness, quality checks), an
 * upload in progress (so a dropped connection or a page reload carries on where it stopped) and the publish.
 * The recordings list reads it to show each session's state.
 *
 * Pure functions that return a new journal, plus a store that writes it one change at a time (the folder
 * handles commit a file only on close, so a crash leaves the previous version). DOM-free; tested in
 * tests/studioSessionJournal.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamSessionJournal = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const FILENAME = "session-journal.json";
  const KIND = "bhajan-planner-session-journal";
  const SCHEMA = 1;
  const MAX_HISTORY = 200;
  const SECTIONS = ["stems", "console", "reference", "project", "render", "upload", "publish"];

  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
  const str = (v, max = 400) => (v == null ? null : String(v).slice(0, max));
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const iso = (clock) => new Date(typeof clock === "function" ? clock() : Date.now()).toISOString();

  function create(meta = {}, clock) {
    const at = iso(clock);
    return {
      kind: KIND,
      schema: SCHEMA,
      sessionDate: str(meta.sessionDate, 20),
      sessionUid: str(meta.sessionUid, 120),
      createdAt: at,
      updatedAt: at,
      stems: null,
      console: null,
      reference: null,
      project: null,
      render: null,
      upload: null,
      publish: null,
      abandonedUploads: [],
      history: []
    };
  }

  /**
   * Reads a journal (text or object). Unknown fields are dropped and a malformed section is discarded (and
   * reported) rather than trusted; a journal written by a newer app version is refused, like a newer project.
   * -> { journal, problems }
   */
  function parse(input) {
    let doc = input;
    if (typeof input === "string") {
      try {
        doc = JSON.parse(input);
      } catch (_) {
        throw new Error("The session journal is not valid JSON.");
      }
    }
    if (!isObj(doc) || doc.kind !== KIND) throw new Error("This file is not a session journal.");
    const schema = Number(doc.schema) || 0;
    if (schema > SCHEMA) {
      throw new Error(`The session journal was written by a newer version of the studio (format ${schema}). Update the page.`);
    }
    const problems = [];
    const j = create({ sessionDate: doc.sessionDate, sessionUid: doc.sessionUid });
    j.createdAt = str(doc.createdAt, 40) || j.createdAt;
    j.updatedAt = str(doc.updatedAt, 40) || j.updatedAt;
    const checks = {
      stems: (s) => Array.isArray(s.stems) && typeof s.ok === "boolean",
      console: (s) => isObj(s.settings),
      reference: (s) => typeof s.file === "string" && Number.isFinite(Number(s.offsetSec)),
      project: (s) => typeof s.file === "string",
      render: (s) => typeof s.file === "string" && isObj(s.format) && Number.isFinite(Number(s.bytes)),
      upload: (s) => typeof s.key === "string" && typeof s.uploadId === "string" && Array.isArray(s.parts) &&
        Number(s.partSize) > 0 && Number(s.totalParts) > 0,
      publish: (s) => typeof s.key === "string"
    };
    SECTIONS.forEach((name) => {
      const sec = doc[name];
      if (sec == null) return;
      if (isObj(sec) && checks[name](sec)) {
        j[name] = clone(sec);
      } else {
        problems.push(`Ignored a damaged "${name}" entry in the session journal.`);
      }
    });
    if (j.upload) {
      j.upload.parts = j.upload.parts
        .filter((p) => isObj(p) && Number.isInteger(Number(p.n)) && Number(p.n) >= 1 && typeof p.etag === "string" && p.etag)
        .map((p) => ({ n: Number(p.n), etag: p.etag }));
    }
    if (Array.isArray(doc.abandonedUploads)) {
      j.abandonedUploads = doc.abandonedUploads
        .filter((u) => isObj(u) && typeof u.key === "string" && typeof u.uploadId === "string")
        .slice(-20)
        .map((u) => ({ key: u.key, uploadId: u.uploadId }));
    }
    if (Array.isArray(doc.history)) j.history = doc.history.filter(isObj).slice(-MAX_HISTORY).map(clone);
    return { journal: j, problems };
  }

  function serialize(j) {
    return JSON.stringify(j, null, 2);
  }

  // Every change goes through here: a copy, the change, the time and a line of history.
  function change(j, event, detail, fn, clock) {
    if (!isObj(j) || j.kind !== KIND) throw new Error("Not a session journal.");
    const next = clone(j);
    fn(next);
    next.updatedAt = iso(clock);
    next.history = (next.history || []).concat([Object.assign({ at: next.updatedAt, event }, detail || {})]).slice(-MAX_HISTORY);
    return next;
  }

  /**
   * verification: { ok, stems: [{ role, name, bytes, frames, sampleRate, bitDepth, pcmSha256, recordedPcmSha256?,
   * source }], aligned, frameDiff, bitExact, problems: [] }
   */
  function recordStems(j, verification, clock) {
    const v = verification || {};
    return change(j, "stems-verified", { ok: Boolean(v.ok), problems: (v.problems || []).length }, (n) => {
      n.stems = {
        checkedAt: iso(clock),
        ok: Boolean(v.ok),
        aligned: v.aligned == null ? null : Boolean(v.aligned),
        frameDiff: num(v.frameDiff),
        bitExact: v.bitExact == null ? null : Boolean(v.bitExact),
        stems: (v.stems || []).map((s) => ({
          role: str(s.role, 10),
          name: str(s.name, 200),
          bytes: num(s.bytes),
          frames: num(s.frames),
          sampleRate: num(s.sampleRate),
          bitDepth: num(s.bitDepth),
          pcmSha256: str(s.pcmSha256, 64),
          recordedPcmSha256: str(s.recordedPcmSha256, 64),
          source: str(s.source, 20)
        })),
        problems: (v.problems || []).map((p) => str(p, 300))
      };
    }, clock);
  }

  function recordConsole(j, settings, clock) {
    return change(j, "console-saved", null, (n) => {
      n.console = { savedAt: iso(clock), settings: clone(settings) };
    }, clock);
  }

  function recordReference(j, ref, clock) {
    const r = ref || {};
    return change(j, "reference-aligned", { offsetSec: num(r.offsetSec), confidence: num(r.confidence) }, (n) => {
      n.reference = {
        file: str(r.file, 200),
        offsetSec: num(r.offsetSec) || 0,
        confidence: num(r.confidence),
        method: str(r.method, 40),
        alignedAt: iso(clock)
      };
    }, clock);
  }

  function recordProject(j, info, clock) {
    const p = info || {};
    return change(j, "project-saved", { markers: num(p.markerCount) }, (n) => {
      n.project = { file: str(p.file, 200) || "daw-project.json", savedAt: iso(clock), markerCount: num(p.markerCount) };
    }, clock);
  }

  /**
   * A new final render. An upload still in progress for a different file can never be completed now: it is
   * moved to `abandonedUploads` so the studio can cancel it on R2 (it is not charged for, but it is clutter).
   * render: { file, format: { id, container, codec, bitDepth?, kbps?, sampleRate }, bytes, sha256, durationSec,
   * loudness, gate: { pass, checks }, markers }
   */
  function recordRender(j, render, clock) {
    const r = render || {};
    return change(j, "rendered", { file: str(r.file, 200), pass: r.gate ? Boolean(r.gate.pass) : null }, (n) => {
      const up = n.upload;
      if (up && !up.completedAt && (up.fileSha256 !== r.sha256 || up.fileBytes !== num(r.bytes) || up.file !== r.file)) {
        n.abandonedUploads = (n.abandonedUploads || []).concat([{ key: up.key, uploadId: up.uploadId }]).slice(-20);
        n.upload = null;
      }
      n.render = {
        at: iso(clock),
        file: str(r.file, 200),
        format: clone(r.format || {}),
        bytes: num(r.bytes),
        sha256: str(r.sha256, 64),
        durationSec: num(r.durationSec),
        loudness: clone(r.loudness || null),
        gate: clone(r.gate || null),
        markers: Array.isArray(r.markers) ? clone(r.markers) : null
      };
    }, clock);
  }

  function recordGate(j, gate, clock) {
    return change(j, "quality-checked", { pass: Boolean(gate && gate.pass) }, (n) => {
      if (n.render) n.render.gate = clone(gate);
    }, clock);
  }

  /** upload: { key, uploadId, partSize, totalParts, file, fileBytes, fileSha256, contentType } */
  function startUpload(j, upload, clock) {
    const u = upload || {};
    return change(j, "upload-started", { key: str(u.key, 300), parts: num(u.totalParts) }, (n) => {
      n.upload = {
        key: str(u.key, 300),
        uploadId: str(u.uploadId, 300),
        partSize: num(u.partSize),
        totalParts: num(u.totalParts),
        file: str(u.file, 200),
        fileBytes: num(u.fileBytes),
        fileSha256: str(u.fileSha256, 64),
        contentType: str(u.contentType, 80),
        parts: [],
        startedAt: iso(clock),
        completedAt: null,
        url: null
      };
    }, clock);
  }

  // Part progress is frequent: it updates the record without adding a history line per part.
  function recordPart(j, partNumber, etag, clock) {
    if (!j.upload) throw new Error("No upload in progress.");
    const n = clone(j);
    const parts = n.upload.parts.filter((p) => p.n !== Number(partNumber));
    parts.push({ n: Number(partNumber), etag: String(etag) });
    parts.sort((a, b) => a.n - b.n);
    n.upload.parts = parts;
    n.updatedAt = iso(clock);
    return n;
  }

  function completeUpload(j, info, clock) {
    return change(j, "uploaded", { key: j.upload ? j.upload.key : null }, (n) => {
      if (!n.upload) throw new Error("No upload in progress.");
      n.upload.completedAt = iso(clock);
      n.upload.url = str(info && info.url, 600);
    }, clock);
  }

  // A single-request upload (small files) has no upload id: record it as already complete.
  function recordDirectUpload(j, info, clock) {
    const u = info || {};
    return change(j, "uploaded", { key: str(u.key, 300) }, (n) => {
      n.upload = {
        key: str(u.key, 300),
        uploadId: "",
        partSize: num(u.fileBytes) || 1,
        totalParts: 1,
        file: str(u.file, 200),
        fileBytes: num(u.fileBytes),
        fileSha256: str(u.fileSha256, 64),
        contentType: str(u.contentType, 80),
        parts: [],
        startedAt: iso(clock),
        completedAt: iso(clock),
        url: str(u.url, 600)
      };
    }, clock);
  }

  function dropUpload(j, reason, clock) {
    return change(j, "upload-cancelled", { reason: str(reason, 200) }, (n) => {
      const up = n.upload;
      if (up && up.uploadId && !up.completedAt) {
        n.abandonedUploads = (n.abandonedUploads || []).concat([{ key: up.key, uploadId: up.uploadId }]).slice(-20);
      }
      n.upload = null;
    }, clock);
  }

  function clearAbandoned(j, uploadId, clock) {
    return change(j, "upload-aborted", { uploadId: str(uploadId, 300) }, (n) => {
      n.abandonedUploads = (n.abandonedUploads || []).filter((u) => u.uploadId !== uploadId);
    }, clock);
  }

  /** publish: { key, url, audioId, title, timestampCount, linkedCount, sha256 } */
  function recordPublish(j, publish, clock) {
    const p = publish || {};
    return change(j, "published", { audioId: num(p.audioId), timestamps: num(p.timestampCount) }, (n) => {
      n.publish = {
        at: iso(clock),
        key: str(p.key, 300),
        url: str(p.url, 600),
        audioId: num(p.audioId),
        title: str(p.title, 300),
        timestampCount: num(p.timestampCount),
        linkedCount: num(p.linkedCount),
        sha256: str(p.sha256, 64) || (n.render ? n.render.sha256 : null),
        file: str(p.file, 200) || (n.render ? n.render.file : null)
      };
    }, clock);
  }

  /**
   * The upload that can be continued for this file, or null: same name and size, and the same checksum when
   * both are known, with an upload id that was not completed.
   */
  function resumableUpload(j, file) {
    const up = j && j.upload;
    if (!up || up.completedAt || !up.uploadId || !file) return null;
    if (up.fileBytes !== Number(file.bytes) || (file.name && up.file && up.file !== file.name)) return null;
    if (file.sha256 && up.fileSha256 && file.sha256 !== up.fileSha256) return null;
    return clone(up);
  }

  // A finished upload of this same file (the publish after it may not have happened): { key, url } or null.
  function completedUpload(j, file) {
    const up = j && j.upload;
    if (!up || !up.completedAt || !up.url || !file) return null;
    if (up.fileBytes !== Number(file.bytes)) return null;
    if (file.sha256 && up.fileSha256 && file.sha256 !== up.fileSha256) return null;
    return { key: up.key, url: up.url };
  }

  // What LiveStudioR2Upload.uploadFileToR2AndPublish({ journal }) expects, backed by a store.
  function uploadAdapter(store) {
    return {
      resumable: (file) => resumableUpload(store.current(), file),
      uploaded: (file) => completedUpload(store.current(), file),
      started: (info) => store.update((j, c) => startUpload(j, info, c)),
      part: (n, etag) => store.update((j, c) => recordPart(j, n, etag, c), { lazy: true }),
      completed: (info) => store.update((j, c) => completeUpload(j, info, c)),
      direct: (info) => store.update((j, c) => recordDirectUpload(j, info, c)),
      dropped: (reason) => store.update((j, c) => dropUpload(j, reason, c))
    };
  }

  /**
   * Where the session stands, for the recordings list and the "what next" line:
   * { stage, label, next } with stage one of recorded | problem | verified | editing | rendered |
   * gate-failed | uploading | uploaded | published | changed.
   */
  function status(j) {
    if (!j) return { stage: "recorded", label: "Recorded", next: "Open it in the DAW." };
    const r = j.render;
    const pub = j.publish;
    if (pub && r && pub.sha256 && r.sha256 && pub.sha256 !== r.sha256) {
      return { stage: "changed", label: "Edited since it was published", next: "Upload the new render to replace the published audio." };
    }
    if (pub) return { stage: "published", label: `Published${pub.title ? `: ${pub.title}` : ""}`, next: "" };
    const up = j.upload;
    if (up && up.completedAt) return { stage: "uploaded", label: "Uploaded, not yet published", next: "Press Upload to finish publishing." };
    if (up) {
      return {
        stage: "uploading",
        label: `Upload stopped at ${up.parts.length} of ${up.totalParts} parts`,
        next: "Press Upload: it continues with the parts already sent."
      };
    }
    if (r) {
      if (r.gate && r.gate.pass === false) {
        return { stage: "gate-failed", label: "Rendered, quality checks failed", next: "Fix the issues listed, render again, or upload anyway." };
      }
      return { stage: "rendered", label: `Rendered (${(r.format && r.format.label) || r.file})`, next: "Preview it, then press Upload." };
    }
    if (j.project) return { stage: "editing", label: "Being edited", next: "Render the final mix." };
    if (j.stems && !j.stems.ok) return { stage: "problem", label: "Stem check failed", next: (j.stems.problems || [])[0] || "Check the stems." };
    if (j.stems) return { stage: "verified", label: j.stems.bitExact ? "Stems verified (bit-exact)" : "Stems verified", next: "Open it in the DAW." };
    return { stage: "recorded", label: "Recorded", next: "Open it in the DAW." };
  }

  /**
   * One writer per session folder. io: { read() -> text|null, write(text) -> true|false }. update(fn) applies
   * fn to the current journal and writes it; writes happen one at a time, in order. `lazy: true` (upload
   * progress) starts a write at once unless one is already under way; changes made meanwhile go out together
   * in the next write. So a finished part is on disk within one write's time (a page reloaded during an
   * upload loses at most the parts of the write in flight), and a burst of parts costs one more write.
   * flush() waits for everything queued.
   */
  function createStore(io, options = {}) {
    const clock = options.clock;
    const onError = typeof options.onError === "function" ? options.onError : () => { };
    let journal = null;
    let chain = Promise.resolve();
    let lazyRunning = false;
    let lazyPending = false;
    let writes = 0;

    function lazyWrite() {
      if (lazyRunning) {
        lazyPending = true;
        return;
      }
      lazyRunning = true;
      persist().then(() => {
        lazyRunning = false;
        if (lazyPending) {
          lazyPending = false;
          lazyWrite();
        }
      });
    }

    function persist() {
      const text = serialize(journal);
      chain = chain.then(async () => {
        try {
          const ok = await io.write(text);
          writes += 1;
          if (ok === false) onError(new Error("The session journal could not be written."));
        } catch (err) {
          onError(err);
        }
      });
      return chain;
    }

    return {
      async load(meta) {
        let text = null;
        try {
          text = await io.read();
        } catch (_) {
          text = null;
        }
        let problems = [];
        if (text) {
          const res = parse(text);
          journal = res.journal;
          problems = res.problems;
        } else {
          journal = create(meta, clock);
        }
        return { journal: clone(journal), problems, existed: Boolean(text) };
      },
      current: () => clone(journal),
      async update(fn, opts = {}) {
        if (!journal) throw new Error("Load the session journal first.");
        journal = fn(journal, clock);
        if (opts.lazy) {
          lazyWrite();
          return clone(journal);
        }
        await persist();
        return clone(journal);
      },
      async flush() {
        // the write in flight may start one more (the changes made while it ran)
        for (let guard = 0; guard < 1000 && (lazyRunning || lazyPending); guard += 1) await chain;
        await chain;
      },
      writeCount: () => writes
    };
  }

  return {
    FILENAME,
    KIND,
    SCHEMA,
    create,
    parse,
    serialize,
    recordStems,
    recordConsole,
    recordReference,
    recordProject,
    recordRender,
    recordGate,
    startUpload,
    recordPart,
    completeUpload,
    recordDirectUpload,
    dropUpload,
    clearAbandoned,
    recordPublish,
    resumableUpload,
    completedUpload,
    uploadAdapter,
    status,
    createStore
  };
});
