/**
 * Multitrack Direct-to-SSD Recorder, State Machine, Local Session Storage & Direct-to-R2 Publisher
 * Streams raw pre-FX 24-bit/48kHz discrete WAV stems (crash-safe 30 s segments) and, while live, the
 * exact broadcast MP3 bytes (live stream copy) to, in this order of preference:
 *   1) User-picked SSD Folder: <PickedFolder>/BhajanPlanner/Recordings/YYYY-MM-DD/<session-uid>/
 *   2) The bridge's recordings folder (default, no prompt): E:\BhajanPlanner\Recordings\..., reached
 *      through the local audio bridge (live-stream-bridge-storage.js). In bridge capture mode the bridge
 *      writes the stems itself, bit-exact ("external stems"); the browser writes the rest of the session.
 *   3) Automatic Default SSD Vault (OPFS, zero-prompt fallback when the bridge is not running):
 *      BhajanPlanner/Recordings/YYYY-MM-DD/<session-uid>/
 * Only the final rendered master is uploaded: direct browser -> Cloudflare R2 presigned PUT / multipart
 * (0 audio bytes via Railway), with crash recovery of stems and an offline queue for final masters.
 */
(function (rootScope, factory) {
  const api = factory(rootScope);
  if (rootScope && typeof rootScope === "object") {
    rootScope.LiveStudioRecorder = api;
  }
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(
  typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : self),
  function (window) {
    "use strict";

    const RECOVERY_META_KEY = "bp_studio_last_recording_recovery";
    const FS_HANDLE_DB = "bp_studio_fs_handles_v1";
    const FS_HANDLE_STORE = "dir_handles";
    const DEFAULT_SSD_HANDLE_KEY = "default_ssd_dir";
    const WavUtils =
      (typeof require === "function" ? require("./live-stream-wav-utils") : null) ||
      window.LiveStreamWavUtils;
    // Cloudflare publishing lives in its own module; re-exported below so callers keep one API.
    const Uploads =
      (typeof require === "function" ? require("./live-stream-r2-upload") : null) ||
      window.LiveStudioR2Upload;

    let selectedDirHandle = null;
    let savedPendingDirHandle = null;
    // The bridge's recordings folder (a BridgeDirectoryHandle) while the local audio bridge is connected.
    let bridgeRootHandle = null;
    let bridgeStorageInfo = null;
    // Two separate session folders: a recording writes only into its own (recordingState.targetDir), and
    // the DAW and the studio's session tools work on the session that is open (dawSession). One shared
    // handle once let a recording's files land in the session the DAW had open, and the DAW's renders in
    // the folder being recorded.
    let dawSession = null; // { sessionDate, sessionUid, dir }
    let lastRecordedSession = null; // the recording that stopped last: { sessionDate, sessionUid, dir }
    let testOpfsRootOverride = null;
    let persistRequested = false;
    let recordingState = null;
    let lastSessionUid = null;
    let machineState = "idle"; // idle | preflight | recording | finalizing | verified | error
    let writeChain = Promise.resolve();
    let headerSyncTimer = null;
    let streamCopyState = null;
    let lastStreamCopy = null;

    const STEM_CH1_FILENAME = "Ch1_Vocals_DRY.wav";
    const STEM_CH2_FILENAME = "Ch2_Instruments_DRY.wav";
    // Exact MP3 bytes sent to listeners (live EQ version), saved on the SSD only, never uploaded.
    const LIVE_COPY_FILENAME = "Live_Reference.mp3";

    function makeFileBlob(parts, filename, type) {
      if (typeof File === "function") {
        return new File(parts, filename, { type });
      }
      const blob = new Blob(parts, { type });
      blob.name = filename;
      return blob;
    }

    function setTestOpfsRoot(rootHandle) {
      testOpfsRootOverride = rootHandle || null;
    }

    function isOpfsVaultSupported() {
      if (testOpfsRootOverride) return true;
      return (
        typeof navigator !== "undefined" &&
        Boolean(navigator.storage) &&
        typeof navigator.storage.getDirectory === "function"
      );
    }

    async function getDefaultOpfsRoot(overrideRoot) {
      if (overrideRoot) return overrideRoot;
      if (testOpfsRootOverride) return testOpfsRootOverride;
      if (
        typeof navigator !== "undefined" &&
        navigator.storage &&
        typeof navigator.storage.getDirectory === "function"
      ) {
        if (!persistRequested && typeof navigator.storage.persist === "function") {
          persistRequested = true;
          navigator.storage.persist().catch(() => { });
        }
        try {
          return await navigator.storage.getDirectory();
        } catch (err) {
          console.warn("[LiveRecorder] Default OPFS SSD Vault unavailable:", err.message);
          return null;
        }
      }
      return null;
    }

    function openHandleDb() {
      return new Promise((resolve, reject) => {
        if (typeof window === "undefined" || !window.indexedDB) {
          reject(new Error("IndexedDB unavailable"));
          return;
        }
        const req = window.indexedDB.open(FS_HANDLE_DB, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(FS_HANDLE_STORE)) {
            db.createObjectStore(FS_HANDLE_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IndexedDB handle DB open failed"));
      });
    }

    async function saveDirectoryHandle(handle) {
      if (!handle || typeof window === "undefined" || !window.indexedDB) return false;
      try {
        const db = await openHandleDb();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(FS_HANDLE_STORE, "readwrite");
          tx.objectStore(FS_HANDLE_STORE).put(handle, DEFAULT_SSD_HANDLE_KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
        return true;
      } catch (_) {
        return false;
      }
    }

    async function loadSavedDirectoryHandle() {
      if (typeof window === "undefined" || !window.indexedDB) return null;
      try {
        const db = await openHandleDb();
        const handle = await new Promise((resolve, reject) => {
          const tx = db.transaction(FS_HANDLE_STORE, "readonly");
          const req = tx.objectStore(FS_HANDLE_STORE).get(DEFAULT_SSD_HANDLE_KEY);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        });
        db.close();
        return handle;
      } catch (_) {
        return null;
      }
    }

    async function restoreSavedDirectory({ requestIfNeeded = false } = {}) {
      if (selectedDirHandle) {
        return { restored: true, pendingPermission: false, name: selectedDirHandle.name };
      }
      const handle = savedPendingDirHandle || (await loadSavedDirectoryHandle());
      if (!handle) {
        return { restored: false, pendingPermission: false, name: null };
      }
      try {
        if (typeof handle.queryPermission === "function") {
          let perm = await handle.queryPermission({ mode: "readwrite" });
          if (perm !== "granted" && requestIfNeeded && typeof handle.requestPermission === "function") {
            perm = await handle.requestPermission({ mode: "readwrite" });
          }
          if (perm === "granted") {
            selectedDirHandle = handle;
            savedPendingDirHandle = null;
            return { restored: true, pendingPermission: false, name: handle.name };
          }
          savedPendingDirHandle = handle;
          return { restored: false, pendingPermission: true, name: handle.name };
        }
        selectedDirHandle = handle;
        savedPendingDirHandle = null;
        return { restored: true, pendingPermission: false, name: handle.name || null };
      } catch (_) {
        return { restored: false, pendingPermission: false, name: null };
      }
    }

    function enqueueWrite(task) {
      writeChain = writeChain.then(task).catch((err) => {
        console.error("[LiveRecorder] Disk write error:", err);
        if (recordingState) {
          recordingState.writeErrorCount = (recordingState.writeErrorCount || 0) + 1;
          recordingState.lastWriteError = err.message || String(err);
        }
      });
      return writeChain;
    }

    // ---- Crash-safe segmented writer ------------------------------------------------------------
    // createWritable() writes into a swap file that only replaces the real file on close(), so one
    // long-lived stream per stem loses the whole recording on a tab crash or power loss. Instead,
    // bytes go into numbered part files inside "<filename>.parts/", each closed (= committed to disk)
    // every SEGMENT_SECONDS. finalize stitches header + parts into <filename>; a crash loses at most
    // the open segment, and recoverSegmentedFile() rebuilds the file from the parts on next load.
    //
    // A part's bytes stay in memory until its close succeeded. A failed write or close (the disk full for
    // a moment, the bridge restarting) keeps them for a retry instead of dropping 30 s of one channel, and
    // the stitch takes them from memory if the disk never accepts them. Every WAV part but the last holds
    // exactly segmentBytes, so a part lost in a crash becomes silence of exactly its length: the stems
    // stay sample-aligned.
    const SEGMENT_SECONDS = 30;
    const PARTS_SUFFIX = ".parts";
    const WAV_HEADER_BYTES = 44;
    const MAX_UNSAVED_BYTES_PER_STEM = 128 * 1024 * 1024; // about 15 minutes of one 24-bit stem

    function partName(index) {
      return `${String(index).padStart(6, "0")}.part`;
    }

    async function writeJsonFile(dirHandle, filename, obj) {
      const fh = await dirHandle.getFileHandle(filename, { create: true });
      const wr = await fh.createWritable();
      await wr.write(JSON.stringify(obj, null, 2));
      await wr.close();
    }

    function segmentBytesFor(format) {
      const raw = Math.max(64 * 1024, Math.round((format.bytesPerSecond || 144000) * SEGMENT_SECONDS));
      if (format.kind !== "wav") return raw;
      const frameBytes = Math.max(1, ((Number(format.bitDepth) || 24) / 8) * (Number(format.numChannels) || 1));
      return raw - (raw % frameBytes); // whole frames, so a padded part keeps the channels aligned
    }

    async function createSegmentedWriter(dirHandle, filename, format) {
      const partsDir = await dirHandle.getDirectoryHandle(filename + PARTS_SUFFIX, { create: true });
      const segmentBytes = segmentBytesFor(format);
      const fullFormat = Object.assign({}, format, { segmentBytes });
      await writeJsonFile(partsDir, "format.json", fullFormat);
      return {
        dirHandle,
        filename,
        format: fullFormat,
        partsDir,
        partIndex: 0,
        open: false, // a part is being filled (its stream may be null: kept in memory only)
        current: null,
        currentChunks: [],
        currentBytes: 0,
        totalBytes: 0,
        segmentBytes,
        // parts whose write or close failed: { index, writer, chunks (null once dropped), bytes }
        unsaved: [],
        unsavedBytes: 0,
        lostBytes: 0,
        errors: 0
      };
    }

    function keepUnsaved(w, seg) {
      w.unsaved.push(seg);
      w.unsavedBytes += seg.bytes;
      // Memory is limited: past the cap the oldest parts keep only their length (silence at the stitch).
      for (const old of w.unsaved) {
        if (w.unsavedBytes <= MAX_UNSAVED_BYTES_PER_STEM) break;
        if (old.chunks) {
          old.chunks = null;
          w.unsavedBytes -= old.bytes;
          w.lostBytes += old.bytes;
        }
      }
    }

    async function closeCurrentSegment(w) {
      if (!w || !w.open) return;
      const seg = { index: w.partIndex, writer: w.current, chunks: w.currentChunks, bytes: w.currentBytes };
      w.open = false;
      w.current = null;
      w.currentChunks = [];
      w.currentBytes = 0;
      if (!seg.writer) {
        keepUnsaved(w, seg); // its stream failed earlier: written from memory by the next retry
        return;
      }
      try {
        await seg.writer.close();
      } catch (err) {
        keepUnsaved(w, seg);
        throw err;
      }
    }

    // Commits the parts a failure left in memory, oldest first. The same stream is closed again first (a
    // bridge move that failed can simply be repeated), else the part is written again from memory.
    async function retryUnsavedParts(w) {
      while (w.unsaved.length) {
        const seg = w.unsaved[0];
        if (!seg.chunks) {
          w.unsaved.shift(); // only its length is left: the stitch writes silence for it
          continue;
        }
        let ok = false;
        if (seg.writer) {
          try {
            await seg.writer.close();
            ok = true;
          } catch (_) {
            seg.writer = null;
          }
        }
        if (!ok) {
          const fh = await w.partsDir.getFileHandle(partName(seg.index), { create: true });
          const wr = await fh.createWritable();
          for (const c of seg.chunks) await wr.write(c);
          await wr.close();
        }
        w.unsaved.shift();
        w.unsavedBytes -= seg.bytes;
      }
    }

    // Appends bytes to the stem. Parts fill to exactly segmentBytes; a part whose stream cannot be opened
    // or breaks goes on filling in memory and is written when the disk works again. Throws after the
    // bytes are safe in memory, so the failure is counted and shown.
    async function segmentedWrite(w, bytes) {
      let firstError = null;
      const note = (err) => {
        w.errors += 1;
        if (!firstError) firstError = err;
      };
      let off = 0;
      while (off < bytes.byteLength) {
        if (!w.open) {
          if (w.unsaved.length) {
            try {
              await retryUnsavedParts(w);
            } catch (_) { } // still failing: they stay in memory
          }
          w.partIndex += 1;
          w.open = true;
          w.current = null;
          w.currentChunks = [];
          w.currentBytes = 0;
          try {
            const fh = await w.partsDir.getFileHandle(partName(w.partIndex), { create: true });
            w.current = await fh.createWritable();
          } catch (err) {
            note(err); // this part is kept in memory only
          }
        }
        const piece = bytes.subarray(off, Math.min(bytes.byteLength, off + (w.segmentBytes - w.currentBytes)));
        off += piece.byteLength;
        w.totalBytes += piece.byteLength;
        w.currentChunks.push(piece);
        w.currentBytes += piece.byteLength;
        if (w.current) {
          try {
            await w.current.write(piece);
          } catch (err) {
            // A stream that failed is broken: the rest of this part waits in memory.
            const broken = w.current;
            w.current = null;
            try {
              if (typeof broken.abort === "function") await broken.abort();
            } catch (_) { }
            note(err);
          }
        }
        if (w.currentBytes >= w.segmentBytes) {
          try {
            await closeCurrentSegment(w);
          } catch (err) {
            note(err);
          }
        }
      }
      if (firstError) throw firstError;
    }

    function partIndexOf(name) {
      const m = /^(\d{6})\.part$/.exec(name);
      return m ? Number(m[1]) : 0;
    }

    /**
     * header + parts -> <filename>. `memory` (index -> unsaved part) supplies parts the disk never took.
     * In a WAV every part but the last must be exactly segmentBytes: a shorter or missing one is padded
     * with silence (logged), so the audio after it stays in its place.
     */
    async function stitchParts(dirHandle, filename, partsDir, format, memory) {
      const entries = await iterDirEntries(partsDir);
      const onDisk = new Map();
      for (const [n, h] of entries) {
        const idx = h && h.kind === "file" ? partIndexOf(n) : 0;
        if (idx) onDisk.set(idx, h);
      }
      const mem = memory || new Map();
      const last = Math.max(0, ...onDisk.keys(), ...mem.keys());
      const isWav = format && format.kind === "wav";
      const exact = isWav && Number(format.segmentBytes) > 0 ? Number(format.segmentBytes) : 0;
      const plan = []; // { file } | { chunks } | { zeros }
      let dataBytes = 0;
      let paddedBytes = 0;
      for (let idx = 1; idx <= last; idx += 1) {
        let size = 0;
        const m = mem.get(idx);
        if (m) {
          if (m.chunks) plan.push({ chunks: m.chunks });
          else plan.push({ zeros: m.bytes });
          size = m.bytes;
          if (!m.chunks) paddedBytes += m.bytes;
        } else if (onDisk.has(idx)) {
          const f = await onDisk.get(idx).getFile();
          plan.push({ file: f });
          size = f.size;
        }
        if (exact && idx < last && size < exact) {
          plan.push({ zeros: exact - size });
          paddedBytes += exact - size;
          size = exact;
        }
        dataBytes += size;
      }
      const fh = await dirHandle.getFileHandle(filename, { create: true });
      const wr = await fh.createWritable();
      if (isWav) {
        await wr.write(WavUtils.buildWavHeader({
          sampleRate: Number(format.sampleRate) || 48000,
          numChannels: Number(format.numChannels) || 1,
          bitDepth: Number(format.bitDepth) || 24,
          dataByteLength: dataBytes
        }));
      }
      // Parts are small (one segment each), so reading them one at a time keeps memory bounded.
      for (const step of plan) {
        if (step.file) await wr.write(new Uint8Array(await step.file.arrayBuffer()));
        else if (step.chunks) for (const c of step.chunks) await wr.write(c);
        else for (let left = step.zeros; left > 0; left -= 1 << 20) await wr.write(new Uint8Array(Math.min(left, 1 << 20)));
      }
      await wr.close();
      const out = await fh.getFile();
      const expected = (isWav ? WAV_HEADER_BYTES : 0) + dataBytes;
      if (paddedBytes > 0) {
        console.warn(`[LiveRecorder] ${filename}: ${paddedBytes} bytes of audio were lost and are silence in their place.`);
      }
      if (out && out.size === expected) {
        try {
          await dirHandle.removeEntry(filename + PARTS_SUFFIX, { recursive: true });
        } catch (_) { }
      }
      return out;
    }

    async function finalizeSegmentedWriter(w) {
      if (!w) return null;
      try {
        await closeCurrentSegment(w);
      } catch (_) { } // kept in memory, retried below
      try {
        await retryUnsavedParts(w);
      } catch (_) { } // the stitch takes them from memory
      const memory = new Map(w.unsaved.map((seg) => [seg.index, seg]));
      return stitchParts(w.dirHandle, w.filename, w.partsDir, w.format, memory);
    }

    // What the writers of the running recording hold in memory or lost (for the REC pill).
    function writerHealth(st) {
      const out = { unsavedBytes: 0, lostBytes: 0 };
      for (const w of [st && st.ch1Writer, st && st.ch2Writer]) {
        if (!w) continue;
        out.unsavedBytes += w.unsavedBytes + (w.current ? 0 : (w.open ? w.currentBytes : 0));
        out.lostBytes += w.lostBytes;
      }
      return out;
    }

    function isSessionBeingWritten(sessionUid) {
      return Boolean(
        sessionUid &&
        ((recordingState && recordingState.active && recordingState.sessionUid === sessionUid) ||
          (streamCopyState && streamCopyState.active && streamCopyState.sessionUid === sessionUid))
      );
    }

    // The stems of this session are being recorded right now (in this page or by the bridge for it).
    function isSessionBeingRecorded(sessionDate, sessionUid) {
      const st = recordingState;
      return Boolean(
        st && st.active && sessionUid && st.sessionUid === sessionUid && (!sessionDate || st.sessionDate === sessionDate)
      );
    }

    async function recoverSegmentedFile(dirHandle, filename) {
      let partsDir;
      try {
        partsDir = await dirHandle.getDirectoryHandle(filename + PARTS_SUFFIX, { create: false });
      } catch (_) {
        return null;
      }
      const format = await readVaultJsonSafe(partsDir, "format.json");
      if (!format) return null;
      // In the bridge's folder the part that was open at a crash is still on disk as a swap file: take it.
      if (typeof partsDir.adoptSwapFiles === "function") {
        try {
          await partsDir.adoptSwapFiles();
        } catch (_) { }
      }
      return stitchParts(dirHandle, filename, partsDir, format);
    }

    async function recoverSessionFiles(sessDir, sessionUid) {
      if (isSessionBeingWritten(sessionUid)) return 0;
      let recovered = 0;
      for (const name of [STEM_CH1_FILENAME, STEM_CH2_FILENAME, LIVE_COPY_FILENAME]) {
        if (await recoverSegmentedFile(sessDir, name)) recovered += 1;
      }
      return recovered;
    }

    function setBridgeStorageRoot(handle, info) {
      bridgeRootHandle = handle || null;
      bridgeStorageInfo = handle ? Object.assign({}, info || {}) : null;
    }

    function getBridgeStorageInfo() {
      return bridgeStorageInfo ? Object.assign({}, bridgeStorageInfo) : null;
    }

    // Where a new session goes: the bridge's recordings folder while the bridge runs (visible on the SSD,
    // chosen with the bridge's folder dialog, and where bit-exact stems are written), else a folder picked in
    // the browser, else the browser's OPFS vault.
    async function resolveDefaultStorageRoot(opfsOverride) {
      if (bridgeRootHandle) return { root: bridgeRootHandle, backend: "bridge_folder" };
      if (selectedDirHandle) return { root: selectedDirHandle, backend: "user_folder" };
      const opfs = await getDefaultOpfsRoot(opfsOverride);
      return opfs ? { root: opfs, backend: "opfs_vault" } : { root: null, backend: "memory" };
    }

    function isFileSystemApiSupported() {
      return typeof window.showDirectoryPicker === "function";
    }

    async function pickDirectory() {
      if (!isFileSystemApiSupported()) {
        return { ok: false, fallbackOnly: true, name: null };
      }
      const handle = await window.showDirectoryPicker({ mode: "readwrite" });
      selectedDirHandle = handle;
      savedPendingDirHandle = null;
      await saveDirectoryHandle(handle);
      return { ok: true, fallbackOnly: false, name: handle.name };
    }

    function getDirectoryName() {
      return selectedDirHandle ? selectedDirHandle.name : null;
    }

    function getStorageSummary() {
      const mode = bridgeRootHandle
        ? "bridge_folder"
        : selectedDirHandle
          ? "user_folder"
          : isOpfsVaultSupported()
            ? "opfs_vault"
            : "memory";
      return {
        mode,
        folderName: getDirectoryName(),
        savedPendingName: savedPendingDirHandle ? savedPendingDirHandle.name : null,
        vaultPath: "BhajanPlanner/Recordings",
        bridgeFolderPath: bridgeStorageInfo && bridgeStorageInfo.path ? bridgeStorageInfo.path : null,
        bridgeFreeBytes: bridgeStorageInfo && Number.isFinite(bridgeStorageInfo.freeBytes) ? bridgeStorageInfo.freeBytes : null
      };
    }

    function getState() {
      const summary = getStorageSummary();
      return {
        state: machineState,
        active: isRecording(),
        projectUid: recordingState ? recordingState.sessionUid : lastSessionUid,
        folderName: getDirectoryName(),
        storageBackend: recordingState ? recordingState.storageBackend : summary.mode,
        externalStems: Boolean(recordingState && recordingState.externalStems),
        savedPendingName: summary.savedPendingName,
        droppedFrames: recordingState ? (recordingState.droppedFrames || 0) : 0,
        writeErrorCount: recordingState ? (recordingState.writeErrorCount || 0) : 0,
        sampleSyncDriftFrames: recordingState
          ? Math.abs((recordingState.ch1Samples || 0) - (recordingState.ch2Samples || 0))
          : 0,
        offlineQueueCount: Uploads.getPendingUploads().length
      };
    }

    function isRecording() {
      return Boolean(recordingState && recordingState.active);
    }

    async function getDiskEstimate() {
      try {
        if (navigator.storage && typeof navigator.storage.estimate === "function") {
          const est = await navigator.storage.estimate();
          const quota = Number(est.quota) || 0;
          const usage = Number(est.usage) || 0;
          const availableBytes = Math.max(0, quota - usage);
          return { supported: true, quotaBytes: quota, usedBytes: usage, availableBytes };
        }
      } catch (_) { }
      return { supported: false, quotaBytes: 0, usedBytes: 0, availableBytes: null };
    }

    async function resolveSessionDirectory(rootHandle, sessionDate, sessionUid) {
      if (!rootHandle) return null;
      if (typeof rootHandle.getDirectoryHandle !== "function") return rootHandle;
      try {
        const rootLower = String(rootHandle.name || "").trim().toLowerCase();
        const baseDir = rootLower === "bhajanplanner"
          ? rootHandle
          : await rootHandle.getDirectoryHandle("BhajanPlanner", { create: true });
        const recDir = await baseDir.getDirectoryHandle("Recordings", { create: true });
        const dateDir = await recDir.getDirectoryHandle(sessionDate, { create: true });
        const sessDir = await dateDir.getDirectoryHandle(sessionUid, { create: true });
        return sessDir;
      } catch (_) {
        return rootHandle;
      }
    }

    // The folder the DAW and the studio's session tools work in: the open session, else the chosen folder.
    function workDir() {
      return (dawSession && dawSession.dir) || selectedDirHandle;
    }

    function sameSession(a, sessionDate, sessionUid) {
      return Boolean(a && a.sessionUid === sessionUid && (!sessionDate || !a.sessionDate || a.sessionDate === sessionDate));
    }

    // A session's folder by date and id (never created): the recording's own, the open one, the one just
    // recorded, else looked up in the recordings folders.
    async function findSessionDir(sessionDate, sessionUid) {
      if (!sessionUid) return null;
      if (recordingState && recordingState.targetDir && sameSession(recordingState, sessionDate, sessionUid)) return recordingState.targetDir;
      if (dawSession && sameSession(dawSession, sessionDate, sessionUid)) return dawSession.dir;
      if (lastRecordedSession && lastRecordedSession.dir && sameSession(lastRecordedSession, sessionDate, sessionUid)) return lastRecordedSession.dir;
      if (!sessionDate) return null;
      for (const { root } of await getVaultRoots()) {
        const recDir = await getRecordingsDirFromRoot(root);
        if (!recDir) continue;
        try {
          const dateDir = await recDir.getDirectoryHandle(sessionDate, { create: false });
          return await dateDir.getDirectoryHandle(sessionUid, { create: false });
        } catch (_) { }
      }
      return null;
    }

    async function writeFileIn(dir, filename, content) {
      if (!dir || typeof dir.getFileHandle !== "function") return false;
      try {
        const fh = await dir.getFileHandle(filename, { create: true });
        const wr = await fh.createWritable();
        await wr.write(content);
        await wr.close();
        return true;
      } catch (err) {
        console.warn("[LiveRecorder] Could not write session artifact:", filename, err.message);
        return false;
      }
    }

    async function writeFileInSessionDir(filename, content) {
      return writeFileIn(workDir(), filename, content);
    }

    /**
     * The session the DAW works on from now on (its renders, project, journal and caches go there). The
     * session being recorded cannot be opened: its files are still being written.
     */
    async function openSessionForEditing(sessionDate, sessionUid) {
      if (isSessionBeingRecorded(sessionDate, sessionUid)) {
        throw new Error("This session is being recorded right now. Open it after Stop Recording.");
      }
      const dir = await findSessionDir(sessionDate, sessionUid);
      if (!dir) throw new Error(`Recording ${sessionDate}/${sessionUid} was not found.`);
      dawSession = { sessionDate, sessionUid, dir };
      lastSessionUid = sessionUid;
      return { sessionDate, sessionUid };
    }

    function getOpenSession() {
      return dawSession ? { sessionDate: dawSession.sessionDate, sessionUid: dawSession.sessionUid } : null;
    }

    // The DAW works on something without a session folder (a recording kept in memory only).
    function closeSession() {
      dawSession = null;
    }

    // opts.lazy: read on demand when the folder allows it (the bridge's), as the stems always are.
    // opts.sessionDate / opts.sessionUid: read from that session instead of the open one.
    async function readFileFromSessionDir(filename, opts = {}) {
      const dir = opts.sessionUid ? await findSessionDir(opts.sessionDate, opts.sessionUid) : workDir();
      if (!dir || typeof dir.getFileHandle !== "function") return null;
      try {
        const fh = await dir.getFileHandle(filename, { create: false });
        return /^Ch[12]_.*_DRY\.wav$/i.test(filename) || opts.lazy ? await openStemFile(fh) : await fh.getFile();
      } catch (_) { }
      // A later take of a broadcast lives in a folder of its own; the stream copy is in the first take's.
      if (filename === LIVE_COPY_FILENAME && !opts.noLink) {
        const manifest = await readVaultJsonSafe(dir, "project.json");
        const link = manifest && manifest.liveReferenceSession;
        if (link && link.sessionUid && link.sessionUid !== opts.sessionUid) {
          return readFileFromSessionDir(filename, { lazy: opts.lazy, sessionDate: link.sessionDate, sessionUid: link.sessionUid, noLink: true });
        }
      }
      return null;
    }

    /**
     * Writes a session file piece by piece (a long master is too big to build in memory first):
     * { write(bytes), close() -> the file (read on demand for the bridge's folder), abort() }, or null when
     * there is no session folder. The file appears only on close().
     */
    async function removeArtifactFile(filename) {
      const dir = workDir();
      if (!dir || typeof dir.removeEntry !== "function") return false;
      try {
        await dir.removeEntry(filename);
        return true;
      } catch (_) {
        return false;
      }
    }

    async function openArtifactWriter(filename) {
      const dir = workDir();
      if (!dir || typeof dir.getFileHandle !== "function") return null;
      const fh = await dir.getFileHandle(filename, { create: true });
      const wr = await fh.createWritable();
      return {
        write: (data) => wr.write(data),
        // Overwrites bytes written earlier (a header whose sizes are known only at the end), then carries on
        // at endPosition.
        writeAt: async (position, data, endPosition) => {
          await wr.write({ type: "write", position, data });
          await wr.seek(endPosition);
        },
        close: async () => {
          await wr.close();
          return typeof fh.getLazyFile === "function" ? fh.getLazyFile() : fh.getFile();
        },
        abort: async () => {
          try {
            await wr.abort();
          } catch (_) { }
        }
      };
    }

    async function saveWaveformCache(cacheKey, cacheObj) {
      const dir = workDir();
      if (!dir || typeof dir.getDirectoryHandle !== "function") return false;
      try {
        const cacheDir = await dir.getDirectoryHandle("waveform-cache", { create: true });
        const safeKey = String(cacheKey || "stems").replace(/[^a-zA-Z0-9._-]/g, "_") + ".json";
        const fh = await cacheDir.getFileHandle(safeKey, { create: true });
        const wr = await fh.createWritable();
        await wr.write(JSON.stringify(cacheObj));
        await wr.close();
        return true;
      } catch (_) {
        return false;
      }
    }

    async function loadWaveformCache(cacheKey) {
      const dir = workDir();
      if (!dir || typeof dir.getDirectoryHandle !== "function") return null;
      try {
        const cacheDir = await dir.getDirectoryHandle("waveform-cache", { create: false });
        const safeKey = String(cacheKey || "stems").replace(/[^a-zA-Z0-9._-]/g, "_") + ".json";
        const fh = await cacheDir.getFileHandle(safeKey, { create: false });
        const file = await fh.getFile();
        return JSON.parse(await file.text());
      } catch (_) {
        return null;
      }
    }

    function getStats() {
      if (!recordingState) {
        return {
          state: machineState,
          active: false,
          elapsedSeconds: 0,
          elapsedSampleSeconds: 0,
          sampleFrames: 0,
          ch1Samples: 0,
          ch2Samples: 0,
          sampleSyncDriftFrames: 0,
          totalBytes: 0,
          dryCh1Bytes: 0,
          dryCh2Bytes: 0,
          masterBytes: 0,
          writeErrorCount: 0
        };
      }
      const wallSec = recordingState.startedAt
        ? Math.max(0, Math.floor((Date.now() - recordingState.startedAt) / 1000))
        : 0;
      const sampleSecExact = recordingState.sampleRate > 0 && recordingState.totalFrames > 0
        ? recordingState.totalFrames / recordingState.sampleRate
        : wallSec;
      const sampleSec = Math.floor(sampleSecExact);
      const health = writerHealth(recordingState);
      return {
        state: machineState,
        active: recordingState.active,
        sessionUid: recordingState.sessionUid,
        elapsedSeconds: recordingState.totalFrames > 0 ? sampleSec : wallSec,
        elapsedSampleSeconds: sampleSecExact,
        sampleFrames: recordingState.totalFrames,
        ch1Samples: recordingState.ch1Samples || 0,
        ch2Samples: recordingState.ch2Samples || 0,
        sampleSyncDriftFrames: Math.abs((recordingState.ch1Samples || 0) - (recordingState.ch2Samples || 0)),
        totalBytes:
          recordingState.dryCh1Bytes +
          recordingState.dryCh2Bytes +
          recordingState.masterBytes,
        dryCh1Bytes: recordingState.dryCh1Bytes,
        dryCh2Bytes: recordingState.dryCh2Bytes,
        masterBytes: recordingState.masterBytes,
        writeErrorCount: recordingState.writeErrorCount || 0,
        lastWriteError: recordingState.lastWriteError || null,
        externalStems: Boolean(recordingState.externalStems),
        // For the REC pill: audio waiting in memory for the disk, audio lost, space, gaps.
        unsavedBytes: health.unsavedBytes,
        lostBytes: health.lostBytes,
        freeBytes: recordingState.freeBytes == null ? null : recordingState.freeBytes,
        lowSpace: Boolean(recordingState.lowSpace),
        gapCount: (recordingState.bridgeGaps || []).length,
        gapFrames: (recordingState.bridgeGaps || []).reduce((n, g) => n + (Number(g.frames) || 0), 0),
        bridgeState: recordingState.bridgeState || null,
        bridgeStopReason: recordingState.bridgeStopReason || null
      };
    }

    /**
     * The studio's free-space reading while the browser writes the stems (the bridge checks its own disk):
     * lowSpace below 2 GB; mustStop below 256 MB, so the recording can end cleanly with valid stems.
     */
    function noteFreeSpace(freeBytes) {
      const st = recordingState;
      if (!st || !st.active || !Number.isFinite(Number(freeBytes))) return { lowSpace: false, mustStop: false };
      st.freeBytes = Number(freeBytes);
      st.lowSpace = st.freeBytes < 2 * 1024 * 1024 * 1024;
      return { lowSpace: st.lowSpace, mustStop: st.freeBytes < 256 * 1024 * 1024 };
    }

    /**
     * The folder for the next take. While a live stream copy is written for this date, the first take
     * records into its folder (stems and stream copy together); every later take gets a folder of its own
     * that links to the stream copy (a second take once replaced the first one's stems).
     */
    function planTake(sessionDate) {
      const live = streamCopyState && streamCopyState.active && streamCopyState.sessionDate === sessionDate ? streamCopyState : null;
      if (!live) return { sessionUid: `${sessionDate}_Satsang_${Date.now().toString(36)}`, liveReferenceSession: null };
      const takes = live.takes || 0;
      if (takes === 0) return { sessionUid: live.sessionUid, liveReferenceSession: null };
      return {
        sessionUid: `${live.sessionUid}_take${takes + 1}`,
        liveReferenceSession: { sessionDate: live.sessionDate, sessionUid: live.sessionUid }
      };
    }

    // Stems (or their parts, or the bridge's manifest) already in the folder: a take is there.
    async function folderHoldsTake(dir, names) {
      if (!dir || typeof dir.getFileHandle !== "function") return false;
      for (const name of names.concat(["bridge-recording.json"])) {
        try {
          await dir.getFileHandle(name, { create: false });
          return true;
        } catch (_) { }
      }
      for (const name of names) {
        try {
          await dir.getDirectoryHandle(name + PARTS_SUFFIX, { create: false });
          return true;
        } catch (_) { }
      }
      return false;
    }

    async function startRecording(options = {}) {
      if (isRecording()) {
        throw new Error("Recording is already active.");
      }

      machineState = "preflight";
      const diskInfo = await getDiskEstimate();
      if (diskInfo.supported && diskInfo.availableBytes !== null && diskInfo.availableBytes < 120 * 1024 * 1024) {
        machineState = "error";
        throw new Error("Insufficient browser/local disk quota (< 120 MB free). Free SSD space before recording.");
      }

      const sessionDate =
        options.sessionDate && /^\d{4}-\d{2}-\d{2}$/.test(options.sessionDate)
          ? options.sessionDate
          : new Date().toISOString().slice(0, 10);
      let take = options.sessionUid
        ? { sessionUid: String(options.sessionUid), liveReferenceSession: options.liveReferenceSession || null }
        : planTake(sessionDate);
      const bitDepth = [16, 24, 32].includes(Number(options.bitDepth)) ? Number(options.bitDepth) : 24;
      const sampleRate = Number(options.sampleRate) || 48000;
      const publishBitrateKbps = Number(options.publishBitrateKbps) || 192;
      const recordDryCh1 = options.recordDryCh1 !== false;
      const recordDryCh2 = options.recordDryCh2 !== false;

      if (!selectedDirHandle && savedPendingDirHandle && typeof savedPendingDirHandle.queryPermission === "function") {
        try {
          const perm = await savedPendingDirHandle.queryPermission({ mode: "readwrite" });
          if (perm === "granted") {
            selectedDirHandle = savedPendingDirHandle;
            savedPendingDirHandle = null;
          }
        } catch (_) { }
      }

      // Stems recorded by the bridge (bit-exact) live in the bridge's folder, so the whole session does.
      const externalStems = Boolean(options.externalStems);
      let rootHandle;
      let storageBackend;
      if (externalStems) {
        if (!bridgeRootHandle) {
          machineState = "error";
          throw new Error("The audio bridge's recordings folder is not connected.");
        }
        rootHandle = bridgeRootHandle;
        storageBackend = "bridge_folder";
      } else {
        const picked = await resolveDefaultStorageRoot(options.opfsRootHandle);
        rootHandle = picked.root;
        storageBackend = picked.backend;
      }

      const ch1Filename = options.ch1Filename || (rootHandle ? STEM_CH1_FILENAME : `${sessionDate}_${STEM_CH1_FILENAME}`);
      const ch2Filename = options.ch2Filename || (rootHandle ? STEM_CH2_FILENAME : `${sessionDate}_${STEM_CH2_FILENAME}`);

      // The take's folder. A take never replaces another: a planned folder that already holds one moves on
      // to the next take number, and a folder the caller named is refused. (The bridge's own stems are
      // already in place when it records them.)
      let targetDir = null;
      if (rootHandle) {
        targetDir = (await resolveSessionDirectory(rootHandle, sessionDate, take.sessionUid)) || rootHandle;
        for (let n = 2; !externalStems && (await folderHoldsTake(targetDir, [ch1Filename, ch2Filename])); n += 1) {
          if (options.sessionUid || n > 50) {
            machineState = "idle";
            throw new Error("This session folder already holds a recording, so a new take cannot go into it.");
          }
          const base = (take.liveReferenceSession && take.liveReferenceSession.sessionUid) || take.sessionUid;
          const linked = take.liveReferenceSession ||
            (streamCopyState && streamCopyState.sessionUid === base ? { sessionDate, sessionUid: base } : null);
          take = { sessionUid: `${base}_take${n}`, liveReferenceSession: linked };
          targetDir = (await resolveSessionDirectory(rootHandle, sessionDate, take.sessionUid)) || rootHandle;
        }
      }
      const sessionUid = take.sessionUid;
      lastSessionUid = sessionUid;

      const st = {
        active: true,
        storageBackend,
        rootHandle,
        externalStems,
        externalStemInfo: null,
        hasDiskRoot: Boolean(rootHandle),
        sessionDate,
        sessionUid,
        bitDepth,
        sampleRate,
        publishBitrateKbps,
        hardwareCaptureFormat: options.hardwareCaptureFormat || {
          driver: "Browser WASAPI",
          sampleRate,
          channelCount: 2,
          sampleSizeBits: null,
          exportBitDepth: bitDepth
        },
        recordDryCh1,
        recordDryCh2,
        ch1Filename,
        ch2Filename,
        liveReferenceSession: take.liveReferenceSession || null,
        startedAt: Date.now(),
        clockOriginFrames: null,
        totalFrames: 0,
        ch1Samples: 0,
        ch2Samples: 0,
        droppedFrames: 0,
        dryCh1Bytes: 0,
        dryCh2Bytes: 0,
        masterBytes: 0,
        writeErrorCount: 0,
        lastWriteError: null,
        ch1Writer: null,
        ch2Writer: null,
        fallbackCh1Chunks: [],
        fallbackCh2Chunks: []
      };

      if (rootHandle) {
        st.targetDir = targetDir;
        const stemFormat = {
          kind: "wav",
          sampleRate,
          bitDepth,
          numChannels: 1,
          bytesPerSecond: sampleRate * (bitDepth / 8),
          raw: true
        };
        if (recordDryCh1 && !externalStems) {
          st.ch1Writer = await createSegmentedWriter(targetDir, ch1Filename, stemFormat);
        }
        if (recordDryCh2 && !externalStems) {
          st.ch2Writer = await createSegmentedWriter(targetDir, ch2Filename, stemFormat);
        }
      }

      recordingState = st;
      machineState = "recording";
      writeChain = Promise.resolve();
      // Takes made during this broadcast: the next one gets a folder of its own (planTake).
      if (streamCopyState && streamCopyState.active && streamCopyState.sessionDate === sessionDate) {
        streamCopyState.takes = (streamCopyState.takes || 0) + 1;
      }

      try {
        if (window.localStorage) {
          window.localStorage.setItem(RECOVERY_META_KEY, JSON.stringify({
            sessionUid,
            sessionDate,
            storageBackend,
            startedAt: st.startedAt,
            sampleRate,
            bitDepth,
            ch1Filename,
            ch2Filename,
            active: true
          }));
        }
      } catch (_) { }

      clearInterval(headerSyncTimer);
      if (rootHandle && (recordDryCh1 || recordDryCh2)) {
        headerSyncTimer = setInterval(() => {
          if (recordingState !== st || !st.active) return;
          enqueueWrite(async () => {
            if (recordingState !== st) return;
            // Into the recording's own folder, whatever session the DAW has open.
            await writeFileIn(
              st.targetDir,
              "project.checkpoint.json",
              JSON.stringify({
                sessionUid: st.sessionUid,
                sessionDate: st.sessionDate,
                storageBackend: st.storageBackend,
                sampleRate: st.sampleRate,
                bitDepth: st.bitDepth,
                hardwareCaptureFormat: st.hardwareCaptureFormat,
                totalFrames: st.totalFrames,
                ch1Samples: st.ch1Samples,
                ch2Samples: st.ch2Samples,
                sampleSyncDriftFrames: Math.abs((st.ch1Samples || 0) - (st.ch2Samples || 0)),
                dryCh1Bytes: st.dryCh1Bytes,
                dryCh2Bytes: st.dryCh2Bytes,
                masterBytes: st.masterBytes,
                liveReferenceSession: st.liveReferenceSession || null,
                savedAt: new Date().toISOString()
              }, null, 2)
            );
          });
        }, 15000);
        // Node (tests) only: don't let the checkpoint timer keep the process alive. No-op in browsers.
        if (headerSyncTimer && typeof headerSyncTimer.unref === "function") headerSyncTimer.unref();
      }

      return getStats();
    }

    // Progress of stems the bridge is writing (frames on the interface clock).
    function updateExternalStemProgress(progress = {}) {
      const st = recordingState;
      if (!st || !st.externalStems) return;
      const frames = Math.max(0, Number(progress.frames) || 0);
      st.totalFrames = frames;
      st.ch1Samples = st.recordDryCh1 ? frames : 0;
      st.ch2Samples = st.recordDryCh2 ? frames : 0;
      st.dryCh1Bytes = st.recordDryCh1 ? frames * 3 : 0;
      st.dryCh2Bytes = st.recordDryCh2 ? frames * 3 : 0;
      st.droppedFrames = Math.max(0, Number(progress.droppedFrames) || 0);
      st.writeErrorCount = Math.max(st.writeErrorCount || 0, Number(progress.writeErrors) || 0);
      if (progress.lastError) st.lastWriteError = String(progress.lastError);
      if (Array.isArray(progress.gaps)) st.bridgeGaps = progress.gaps.slice(0, 200);
      if (progress.freeBytes != null) st.freeBytes = Number(progress.freeBytes);
      if (progress.lowSpace != null) st.lowSpace = Boolean(progress.lowSpace);
      if (progress.stopReason) st.bridgeStopReason = String(progress.stopReason);
      if (progress.state) st.bridgeState = String(progress.state);
      if (progress.bitExact != null || progress.sampleRate) {
        st.externalStemInfo = Object.assign({}, st.externalStemInfo || {}, {
          bitExact: progress.bitExact != null ? Boolean(progress.bitExact) : (st.externalStemInfo || {}).bitExact,
          sampleRate: Number(progress.sampleRate) || st.sampleRate
        });
      }
    }

    // A page that reloads (or crashed) while the bridge keeps recording takes the session over, so the
    // normal Stop flow finishes it.
    async function adoptExternalRecording(info = {}) {
      if (isRecording()) throw new Error("Recording is already active.");
      if (!bridgeRootHandle) throw new Error("The audio bridge's recordings folder is not connected.");
      const sessionDate = String(info.sessionDate || "");
      const sessionUid = String(info.sessionUid || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate) || !sessionUid) throw new Error("Unknown bridge recording.");
      const sampleRate = Number(info.sampleRate) || 48000;
      const targetDir = await resolveSessionDirectory(bridgeRootHandle, sessionDate, sessionUid);
      lastSessionUid = sessionUid;
      recordingState = {
        active: true,
        storageBackend: "bridge_folder",
        rootHandle: bridgeRootHandle,
        externalStems: true,
        externalStemInfo: { bitExact: info.bitExact !== false, sampleRate, adopted: true },
        hasDiskRoot: true,
        sessionDate,
        sessionUid,
        bitDepth: 24,
        sampleRate,
        publishBitrateKbps: Number(info.publishBitrateKbps) || 192,
        hardwareCaptureFormat: info.hardwareCaptureFormat || { driver: "Local audio bridge", sampleRate, channelCount: 2, sampleSizeBits: null, exportBitDepth: 24 },
        recordDryCh1: true,
        recordDryCh2: true,
        ch1Filename: STEM_CH1_FILENAME,
        ch2Filename: STEM_CH2_FILENAME,
        startedAt: Date.now() - Math.round(((Number(info.frames) || 0) / sampleRate) * 1000),
        clockOriginFrames: null,
        totalFrames: 0,
        ch1Samples: 0,
        ch2Samples: 0,
        droppedFrames: 0,
        dryCh1Bytes: 0,
        dryCh2Bytes: 0,
        masterBytes: 0,
        writeErrorCount: 0,
        lastWriteError: null,
        ch1Writer: null,
        ch2Writer: null,
        fallbackCh1Chunks: [],
        fallbackCh2Chunks: [],
        targetDir
      };
      updateExternalStemProgress(info);
      machineState = "recording";
      writeChain = Promise.resolve();
      return getStats();
    }

    function pushDryPcm(ch1Float, ch2Float, totalFramesFromClock) {
      const st = recordingState;
      if (!st || !st.active || st.externalStems) return;

      const blockLen = ch1Float && ch1Float.length > 0
        ? ch1Float.length
        : (ch2Float && ch2Float.length > 0 ? ch2Float.length : 0);

      if (Number.isFinite(totalFramesFromClock) && totalFramesFromClock > 0) {
        if (st.clockOriginFrames === null) {
          st.clockOriginFrames = Math.max(0, totalFramesFromClock - blockLen);
        }
        const relativeFrames = Math.max(0, totalFramesFromClock - st.clockOriginFrames);
        if (relativeFrames > st.totalFrames) {
          st.totalFrames = relativeFrames;
        }
      } else if (blockLen > 0) {
        st.totalFrames += blockLen;
      }

      if (st.recordDryCh1 && ch1Float && ch1Float.length > 0) {
        st.ch1Samples += ch1Float.length;
        const bytes1 = WavUtils.floatToPcmBytes(ch1Float, st.bitDepth);
        st.dryCh1Bytes += bytes1.byteLength;
        if (st.ch1Writer) {
          enqueueWrite(() => segmentedWrite(st.ch1Writer, bytes1));
        } else {
          st.fallbackCh1Chunks.push(bytes1);
        }
      }

      if (st.recordDryCh2 && ch2Float && ch2Float.length > 0) {
        st.ch2Samples += ch2Float.length;
        const bytes2 = WavUtils.floatToPcmBytes(ch2Float, st.bitDepth);
        st.dryCh2Bytes += bytes2.byteLength;
        if (st.ch2Writer) {
          enqueueWrite(() => segmentedWrite(st.ch2Writer, bytes2));
        } else {
          st.fallbackCh2Chunks.push(bytes2);
        }
      }
    }

    // ---- Live stream copy (SSD only) ---------------------------------------------------------------
    // Saves the exact encoded MP3 bytes that go to listeners, so the operator can review how the
    // stream sounded. It is written whether or not the ingest socket is connected, so network drops
    // don't create gaps. Never uploaded anywhere.
    function isStreamCopyActive() {
      return Boolean(streamCopyState && streamCopyState.active);
    }

    async function startStreamCopy(options = {}) {
      if (isStreamCopyActive()) return getStreamCopyStats();
      const sessionDate =
        options.sessionDate && /^\d{4}-\d{2}-\d{2}$/.test(options.sessionDate)
          ? options.sessionDate
          : new Date().toISOString().slice(0, 10);
      const bitrateKbps = Number(options.bitrateKbps) || 320;
      const sharedRecUid =
        recordingState && recordingState.active && recordingState.sessionDate === sessionDate
          ? recordingState.sessionUid
          : null;
      const sessionUid = options.sessionUid || sharedRecUid || `${sessionDate}_Live_${Date.now().toString(36)}`;

      const sharedRoot = sharedRecUid && recordingState ? recordingState.rootHandle : null;
      const rootHandle = sharedRoot || (await resolveDefaultStorageRoot(options.opfsRootHandle)).root || null;
      const st = {
        active: true,
        sessionDate,
        sessionUid,
        bitrateKbps,
        startedAt: Date.now(),
        bytes: 0,
        writer: null,
        targetDir: null,
        fallbackChunks: [],
        chain: Promise.resolve(),
        writeErrorCount: 0,
        takes: sharedRecUid ? 1 : 0 // the recording it joins is the first take in its folder
      };
      if (rootHandle) {
        st.targetDir = await resolveSessionDirectory(rootHandle, sessionDate, sessionUid);
        st.writer = await createSegmentedWriter(st.targetDir, LIVE_COPY_FILENAME, {
          kind: "mp3",
          bitrateKbps,
          bytesPerSecond: (bitrateKbps * 1000) / 8,
          source: "live_stream"
        });
      }
      streamCopyState = st;
      return getStreamCopyStats();
    }

    function pushStreamChunk(u8) {
      const st = streamCopyState;
      if (!st || !st.active || !u8 || !u8.byteLength) return;
      const copy = new Uint8Array(u8);
      st.bytes += copy.byteLength;
      if (st.writer) {
        st.chain = st.chain.then(() => segmentedWrite(st.writer, copy)).catch((err) => {
          st.writeErrorCount += 1;
          console.error("[LiveRecorder] Stream copy write error:", err);
        });
      } else {
        st.fallbackChunks.push(copy);
      }
    }

    function getStreamCopyStats() {
      const st = streamCopyState;
      if (!st) return { active: false, bytes: 0 };
      return {
        active: st.active,
        sessionUid: st.sessionUid,
        sessionDate: st.sessionDate,
        bitrateKbps: st.bitrateKbps,
        bytes: st.bytes,
        writeErrorCount: st.writeErrorCount
      };
    }

    async function stopStreamCopy() {
      const st = streamCopyState;
      if (!st || !st.active) return null;
      st.active = false;
      await st.chain;
      let file = null;
      if (st.writer) {
        file = await finalizeSegmentedWriter(st.writer);
        try {
          await writeJsonFile(st.targetDir, "live-stream.json", {
            sessionUid: st.sessionUid,
            sessionDate: st.sessionDate,
            source: "live_stream",
            bitrateKbps: st.bitrateKbps,
            bytes: st.bytes,
            startedAt: new Date(st.startedAt).toISOString(),
            endedAt: new Date().toISOString(),
            savedAt: new Date().toISOString()
          });
        } catch (_) { }
      } else if (st.fallbackChunks.length > 0) {
        file = makeFileBlob(st.fallbackChunks, `${st.sessionDate}_${LIVE_COPY_FILENAME}`, "audio/mpeg");
      }
      const result = {
        sessionUid: st.sessionUid,
        sessionDate: st.sessionDate,
        bitrateKbps: st.bitrateKbps,
        bytes: st.bytes,
        file,
        savedToDisk: Boolean(st.writer),
        writeErrorCount: st.writeErrorCount
      };
      lastStreamCopy = result;
      streamCopyState = null;
      return result;
    }

    async function verifyStemFile(file) {
      if (!file || typeof file.slice !== "function" || typeof WavUtils.verifyWavHeaderAndSize !== "function") {
        return { valid: Boolean(file && file.size > 44), byteLength: file ? file.size : 0 };
      }
      try {
        const headBuf = await file.slice(0, Math.min(file.size, 256)).arrayBuffer();
        // Header's data chunk may exceed 256 bytes, so pass actual size comparison separately
        const headerView = new DataView(headBuf);
        if (headBuf.byteLength < 44) return { valid: false, error: "File header < 44 bytes" };
        const dataChunkSize = headerView.getUint32(40, true);
        const matches = dataChunkSize > 0 && file.size >= 44 + dataChunkSize;
        return {
          valid: matches,
          byteLength: file.size,
          dataBytes: dataChunkSize,
          error: matches ? null : `WAV mismatch: declared ${dataChunkSize} data bytes, file size ${file.size}`
        };
      } catch (err) {
        return { valid: false, error: err.message };
      }
    }

    async function stopRecording(timestamps = []) {
      const st = recordingState;
      if (!st || !st.active) return null;
      st.active = false;
      machineState = "finalizing";
      clearInterval(headerSyncTimer);
      headerSyncTimer = null;

      const sampleDuration = st.sampleRate > 0 && st.totalFrames > 0
        ? Math.round(st.totalFrames / st.sampleRate)
        : 0;
      const durationSeconds = Math.max(1, sampleDuration || Math.round((Date.now() - st.startedAt) / 1000));

      await writeChain;

      let dryCh1File = null;
      let dryCh2File = null;
      if (st.externalStems && st.targetDir) {
        // The bridge has closed its stems (record-stop) before this runs: read them for the DAW.
        dryCh1File = st.recordDryCh1 ? await readFileIn(st.targetDir, st.ch1Filename) : null;
        dryCh2File = st.recordDryCh2 ? await readFileIn(st.targetDir, st.ch2Filename) : null;
        if (st.recordDryCh1 && !dryCh1File) {
          st.writeErrorCount = (st.writeErrorCount || 0) + 1;
          st.lastWriteError = "The bridge's CH1 stem was not found.";
        }
      }
      try {
        if (st.ch1Writer) dryCh1File = await finalizeSegmentedWriter(st.ch1Writer);
      } catch (err) {
        st.writeErrorCount = (st.writeErrorCount || 0) + 1;
        st.lastWriteError = err.message || String(err);
      }
      try {
        if (st.ch2Writer) dryCh2File = await finalizeSegmentedWriter(st.ch2Writer);
      } catch (err) {
        st.writeErrorCount = (st.writeErrorCount || 0) + 1;
        st.lastWriteError = err.message || String(err);
      }

      if (st.targetDir && Array.isArray(timestamps) && timestamps.length > 0) {
        await writeFileIn(
          st.targetDir,
          `${st.sessionDate}_Audition_Markers.csv`,
          WavUtils.formatAuditionMarkersCsv(timestamps)
        );
      }

      if (!dryCh1File && st.fallbackCh1Chunks.length > 0) {
        const h1 = WavUtils.buildWavHeader({
          sampleRate: st.sampleRate, numChannels: 1, bitDepth: st.bitDepth, dataByteLength: st.dryCh1Bytes
        });
        dryCh1File = makeFileBlob([h1, ...st.fallbackCh1Chunks], st.ch1Filename, "audio/wav");
      }

      if (!dryCh2File && st.fallbackCh2Chunks.length > 0) {
        const h2 = WavUtils.buildWavHeader({
          sampleRate: st.sampleRate, numChannels: 1, bitDepth: st.bitDepth, dataByteLength: st.dryCh2Bytes
        });
        dryCh2File = makeFileBlob([h2, ...st.fallbackCh2Chunks], st.ch2Filename, "audio/wav");
      }

      // The live stream copy (if this session was also streamed) is finalized by stopStreamCopy().
      // Only hand it back here when it has already been finalized for this same session.
      const masterFile =
        lastStreamCopy && lastStreamCopy.sessionUid === st.sessionUid ? lastStreamCopy.file : null;
      const streamCopySharesSession =
        Boolean(masterFile) || Boolean(streamCopyState && streamCopyState.sessionUid === st.sessionUid);

      // Audio the writers had to replace with silence (memory ran out while the disk failed): normally 0.
      const health = writerHealth(st);
      const v1 = dryCh1File ? await verifyStemFile(dryCh1File) : { valid: !st.recordDryCh1 };
      const v2 = dryCh2File ? await verifyStemFile(dryCh2File) : { valid: !st.recordDryCh2 };
      const verified = Boolean(v1.valid && v2.valid && (st.writeErrorCount || 0) === 0);
      machineState = verified ? "verified" : "error";

      const sessionManifest = {
        schemaVersion: "2.0",
        projectUid: st.sessionUid,
        sessionDate: st.sessionDate,
        storageBackend: st.storageBackend,
        sampleRate: st.sampleRate,
        bitDepth: st.bitDepth,
        publishBitrateKbps: st.publishBitrateKbps,
        hardwareCaptureFormat: st.hardwareCaptureFormat || null,
        totalFrames: st.totalFrames,
        ch1Samples: st.ch1Samples || 0,
        ch2Samples: st.ch2Samples || 0,
        sampleSyncDriftFrames: Math.abs((st.ch1Samples || 0) - (st.ch2Samples || 0)),
        durationSeconds,
        localFiles: {
          ch1Dry: dryCh1File ? dryCh1File.name : null,
          ch2Dry: dryCh2File ? dryCh2File.name : null,
          liveReferenceMp3: streamCopySharesSession ? LIVE_COPY_FILENAME : null
        },
        stemsAreRaw: true,
        stemsRecordedBy: st.externalStems ? "bridge" : "browser",
        stemsBitExact: st.externalStems ? Boolean((st.externalStemInfo || {}).bitExact) : null,
        droppedFrames: st.droppedFrames || 0,
        writeErrorCount: st.writeErrorCount || 0,
        lostAudioBytes: health.lostBytes,
        bridgeGaps: st.externalStems ? (st.bridgeGaps || []) : undefined,
        bridgeStopReason: st.externalStems ? (st.bridgeStopReason || null) : undefined,
        // A later take of a broadcast: the stream copy is in the first take's folder.
        liveReferenceSession: streamCopySharesSession ? null : (st.liveReferenceSession || null),
        timestamps,
        verification: { ch1: v1, ch2: v2, verified },
        savedAt: new Date().toISOString()
      };
      if (st.targetDir) {
        await writeFileIn(st.targetDir, "project.json", JSON.stringify(sessionManifest, null, 2));
      }
      lastRecordedSession = { sessionDate: st.sessionDate, sessionUid: st.sessionUid, dir: st.targetDir || null };
      // The Downloads copy is only for the browser-internal vault, whose files are not visible on disk.
      const offerDownloadsCopy = st.storageBackend === "opfs_vault" || st.storageBackend === "memory";

      try {
        if (window.localStorage) {
          window.localStorage.setItem(RECOVERY_META_KEY, JSON.stringify({
            sessionUid: st.sessionUid,
            sessionDate: st.sessionDate,
            storageBackend: st.storageBackend,
            active: false,
            verified
          }));
        }
      } catch (_) { }

      const fallbackDownloads = [];
      if (offerDownloadsCopy) {
        if (dryCh1File) {
          fallbackDownloads.push({
            label: "Ch 1 Vocals Dry WAV",
            filename: `${st.sessionDate}_Ch1_Vocals_DRY.wav`,
            blob: dryCh1File
          });
        }
        if (dryCh2File) {
          fallbackDownloads.push({
            label: "Ch 2 Instruments Dry WAV",
            filename: `${st.sessionDate}_Ch2_Instruments_DRY.wav`,
            blob: dryCh2File
          });
        }
        if (masterFile) {
          fallbackDownloads.push({
            label: `Live Reference (${st.publishBitrateKbps} kbps MP3)`,
            filename: `${st.sessionDate}_Live_Reference_${st.publishBitrateKbps}k.mp3`,
            blob: masterFile
          });
        }
      }

      const folderPrefix = selectedDirHandle
        ? (String(selectedDirHandle.name || "").trim().toLowerCase() === "bhajanplanner"
          ? selectedDirHandle.name
          : `${selectedDirHandle.name}/BhajanPlanner`)
        : null;

      const result = {
        sessionUid: st.sessionUid,
        projectUid: st.sessionUid,
        sessionDate: st.sessionDate,
        sampleRate: st.sampleRate,
        bitDepth: st.bitDepth,
        durationSeconds,
        sampleFrames: st.totalFrames,
        sampleSyncDriftFrames: Math.abs((st.ch1Samples || 0) - (st.ch2Samples || 0)),
        hardwareCaptureFormat: st.hardwareCaptureFormat || null,
        dryCh1Bytes: st.dryCh1Bytes,
        dryCh2Bytes: st.dryCh2Bytes,
        masterBytes: st.masterBytes,
        dryCh1File,
        dryCh2File,
        masterFile,
        verified,
        verification: { ch1: v1, ch2: v2 },
        storageBackend: st.storageBackend,
        savedToDefaultVault: st.storageBackend === "opfs_vault",
        vaultPath: st.storageBackend === "opfs_vault"
          ? `BhajanPlanner/Recordings/${st.sessionDate}/${st.sessionUid}`
          : null,
        savedToFolder: folderPrefix ? `${folderPrefix}/Recordings/${st.sessionDate}/${st.sessionUid}` : null,
        savedToBridgeFolder: st.storageBackend === "bridge_folder" && bridgeStorageInfo && bridgeStorageInfo.path
          ? `${bridgeStorageInfo.path}\\Recordings\\${st.sessionDate}\\${st.sessionUid}`
          : null,
        stemsRecordedBy: st.externalStems ? "bridge" : "browser",
        stemsBitExact: st.externalStems ? Boolean((st.externalStemInfo || {}).bitExact) : null,
        droppedFrames: st.droppedFrames || 0,
        writeErrorCount: st.writeErrorCount || 0,
        lastWriteError: st.lastWriteError || null,
        lostAudioBytes: health.lostBytes,
        liveReferenceSession: sessionManifest.liveReferenceSession,
        fallbackDownloads
      };

      recordingState = null;
      return result;
    }

    // Stems in the bridge's folder are opened without copying them into the browser (a two-hour stem is a
    // gigabyte): the DAW reads them in slices. Raw stems are never uploaded, so nothing needs a real Blob
    // except a download link, which asks for one (toBlob) when clicked.
    async function openStemFile(fh) {
      return typeof fh.getLazyFile === "function" ? fh.getLazyFile() : fh.getFile();
    }

    async function repairWavFileIfNeeded(dirHandle, filename, fallbackSampleRate = 48000, fallbackBitDepth = 24) {
      if (!dirHandle || typeof dirHandle.getFileHandle !== "function") return null;
      let fh;
      let file;
      try {
        fh = await dirHandle.getFileHandle(filename, { create: false });
        file = await openStemFile(fh);
      } catch (_) {
        return null;
      }
      if (!file || file.size <= 44) return null;

      try {
        const headBuf = await file.slice(0, 44).arrayBuffer();
        const view = new DataView(headBuf);
        const riffOk =
          view.getUint8(0) === 82 && view.getUint8(1) === 73 && view.getUint8(2) === 70 && view.getUint8(3) === 70 &&
          view.getUint8(8) === 87 && view.getUint8(9) === 65 && view.getUint8(10) === 86 && view.getUint8(11) === 69;
        const fmtChannels = riffOk ? (view.getUint16(22, true) || 1) : 1;
        const fmtSampleRate = riffOk ? (view.getUint32(24, true) || fallbackSampleRate) : fallbackSampleRate;
        const fmtBits = riffOk ? (view.getUint16(34, true) || fallbackBitDepth) : fallbackBitDepth;
        const declaredDataBytes = riffOk ? view.getUint32(40, true) : 0;
        const actualDataBytes = Math.max(0, file.size - 44);

        if (!riffOk || declaredDataBytes !== actualDataBytes) {
          const repairedHeader = WavUtils.buildWavHeader({
            sampleRate: fmtSampleRate,
            numChannels: fmtChannels,
            bitDepth: fmtBits,
            dataByteLength: actualDataBytes
          });
          if (typeof fh.createWritable === "function") {
            const wr = await fh.createWritable({ keepExistingData: true });
            await wr.write({ type: "write", position: 0, data: repairedHeader });
            await wr.close();
            return await openStemFile(fh);
          }
          const pcmTail = file.slice(44);
          return makeFileBlob([repairedHeader, pcmTail], filename, "audio/wav");
        }
        return file;
      } catch (_) {
        return file;
      }
    }

    function manifestTimestamps(manifest) {
      if (Array.isArray(manifest.timestamps)) return manifest.timestamps;
      return Array.isArray(manifest.markers) ? manifest.markers : [];
    }

    // ---- Session journal (Phase 8): one store per session, shared by the studio and the DAW ----------
    // Keyed by date and id (not by "the folder that is open"): the studio finishing a recording and the
    // DAW editing another session each get their own session's journal.
    const journalCache = new Map(); // "date/uid" -> { store, problems, existed }
    let lastJournalKey = null;
    function journalIo(dir) {
      const J = window.LiveStreamSessionJournal;
      return {
        read: async () => {
          try {
            const fh = await dir.getFileHandle(J.FILENAME, { create: false });
            return await (await fh.getFile()).text();
          } catch (_) {
            return null;
          }
        },
        write: async (text) => {
          const fh = await dir.getFileHandle(J.FILENAME, { create: true });
          const wr = await fh.createWritable();
          await wr.write(text);
          await wr.close();
          return true;
        }
      };
    }

    /**
     * The journal of a session: meta.sessionDate + meta.sessionUid name it (a recording just made), else it
     * is the session open in the DAW. A LiveStreamSessionJournal store, or null without a session folder.
     */
    async function sessionJournal(meta = {}) {
      const J = window.LiveStreamSessionJournal;
      if (!J) return null;
      let sessionDate = meta.sessionDate || null;
      let sessionUid = meta.sessionUid || null;
      let dir = null;
      if (sessionUid) {
        dir = await findSessionDir(sessionDate, sessionUid);
        if (!sessionDate) {
          const known = [recordingState, dawSession, lastRecordedSession].find((s) => sameSession(s, null, sessionUid));
          sessionDate = known ? known.sessionDate : null;
        }
      } else if (dawSession) {
        ({ sessionDate, sessionUid, dir } = dawSession);
      }
      if (!dir || typeof dir.getFileHandle !== "function") return null;
      const key = `${sessionDate || ""}/${sessionUid || ""}`;
      lastJournalKey = key;
      const hit = journalCache.get(key);
      if (hit) return hit.store;
      const store = J.createStore(journalIo(dir), {
        onError: (err) => console.warn("[LiveRecorder] Session journal not saved:", err.message)
      });
      let loaded;
      try {
        loaded = await store.load({ sessionDate, sessionUid });
      } catch (err) {
        console.warn("[LiveRecorder] Session journal unreadable:", err.message);
        return null;
      }
      journalCache.set(key, { store, problems: loaded.problems, existed: loaded.existed });
      while (journalCache.size > 8) journalCache.delete(journalCache.keys().next().value);
      return store;
    }

    function sessionJournalProblems() {
      const hit = lastJournalKey ? journalCache.get(lastJournalKey) : null;
      return hit ? hit.problems.slice() : [];
    }

    async function readVaultJsonSafe(dirHandle, filename) {
      try {
        const fh = await dirHandle.getFileHandle(filename, { create: false });
        const file = await fh.getFile();
        return JSON.parse(await file.text());
      } catch (_) {
        return null;
      }
    }

    async function getVaultFileSize(dirHandle, filename) {
      try {
        const fh = await dirHandle.getFileHandle(filename, { create: false });
        // Bridge-folder handles report the size without transferring the file.
        if (typeof fh.getSize === "function") return await fh.getSize();
        const f = await fh.getFile();
        return f ? f.size : 0;
      } catch (_) {
        return 0;
      }
    }

    async function readFileIn(dirHandle, filename) {
      try {
        const fh = await dirHandle.getFileHandle(filename, { create: false });
        const f = /^Ch[12]_.*_DRY\.wav$/i.test(filename) ? await openStemFile(fh) : await fh.getFile();
        return f && f.size > 0 ? f : null;
      } catch (_) {
        return null;
      }
    }

    async function iterDirEntries(dirHandle) {
      const out = [];
      if (!dirHandle) return out;
      if (typeof dirHandle.entries === "function") {
        for await (const pair of dirHandle.entries()) {
          out.push(pair);
        }
      } else if (typeof dirHandle.values === "function") {
        for await (const handle of dirHandle.values()) {
          out.push([handle.name, handle]);
        }
      }
      return out;
    }

    async function getRecordingsDirFromRoot(rootHandle) {
      if (!rootHandle || typeof rootHandle.getDirectoryHandle !== "function") return null;
      try {
        const rootLower = String(rootHandle.name || "").trim().toLowerCase();
        const baseDir = rootLower === "bhajanplanner"
          ? rootHandle
          : await rootHandle.getDirectoryHandle("BhajanPlanner", { create: false });
        return await baseDir.getDirectoryHandle("Recordings", { create: false });
      } catch (_) {
        return null;
      }
    }

    // Recordings live in the SSD folder the user chose (when its permission is granted) and/or in the
    // default OPFS vault: listing, loading and crash recovery look in both, the chosen folder first.
    async function getVaultRoots(overrideRoot) {
      if (overrideRoot) return [{ root: overrideRoot, storage: "override" }];
      const roots = [];
      if (bridgeRootHandle) roots.push({ root: bridgeRootHandle, storage: "bridge_folder" });
      if (selectedDirHandle) roots.push({ root: selectedDirHandle, storage: "user_folder" });
      const opfs = await getDefaultOpfsRoot();
      if (opfs && opfs !== selectedDirHandle) roots.push({ root: opfs, storage: "opfs_vault" });
      return roots;
    }

    async function listVaultSessions(overrideRoot) {
      const sessions = [];
      for (const { root, storage } of await getVaultRoots(overrideRoot)) {
        const recDir = await getRecordingsDirFromRoot(root);
        if (recDir) await collectVaultSessions(recDir, storage, sessions);
      }
      sessions.sort((a, b) => {
        const ta = a.savedAt ? Date.parse(a.savedAt) : 0;
        const tb = b.savedAt ? Date.parse(b.savedAt) : 0;
        if (tb !== ta) return tb - ta;
        return String(b.sessionUid).localeCompare(String(a.sessionUid));
      });
      return sessions;
    }

    async function collectVaultSessions(recDir, storage, sessions) {
      const dateEntries = await iterDirEntries(recDir);
      for (const [dateName, dateHandle] of dateEntries) {
        if (!dateHandle || dateHandle.kind !== "directory") continue;
        const sessEntries = await iterDirEntries(dateHandle);
        for (const [uidName, sessHandle] of sessEntries) {
          if (!sessHandle || sessHandle.kind !== "directory") continue;
          // Rebuild stems / stream copy left as committed parts by a crash or power loss.
          try {
            await recoverSessionFiles(sessHandle, uidName);
          } catch (_) { }
          const manifest =
            (await readVaultJsonSafe(sessHandle, "project.json")) ||
            (await readVaultJsonSafe(sessHandle, "project.checkpoint.json")) ||
            {};
          const ch1Size = await getVaultFileSize(sessHandle, "Ch1_Vocals_DRY.wav");
          const ch2Size = await getVaultFileSize(sessHandle, "Ch2_Instruments_DRY.wav");
          const masterSize = await getVaultFileSize(sessHandle, "Live_Reference.mp3");
          const totalBytes = ch1Size + ch2Size + masterSize;
          if (totalBytes <= 44) continue;
          let journalStatus = null;
          const J = window.LiveStreamSessionJournal;
          const journalDoc = J ? await readVaultJsonSafe(sessHandle, J.FILENAME) : null;
          if (journalDoc) {
            try {
              journalStatus = J.status(J.parse(journalDoc).journal);
            } catch (_) {
              journalStatus = null;
            }
          }

          const sr = Number(manifest.sampleRate) || 48000;
          const bits = Number(manifest.bitDepth) || 24;
          const maxDataBytes = Math.max(0, Math.max(ch1Size, ch2Size) - 44);
          const estDurationSec =
            Number(manifest.durationSeconds) ||
            (maxDataBytes > 0 ? Math.max(1, Math.round(maxDataBytes / (sr * (bits / 8)))) : 0);

          sessions.push({
            sessionDate: manifest.sessionDate || dateName,
            sessionUid: manifest.projectUid || manifest.sessionUid || uidName,
            dirNameDate: dateName,
            dirNameUid: uidName,
            totalBytes,
            ch1Bytes: ch1Size,
            ch2Bytes: ch2Size,
            masterBytes: masterSize,
            hasCh1: ch1Size > 44,
            hasCh2: ch2Size > 44,
            hasMaster: masterSize > 0,
            durationSeconds: estDurationSec,
            sampleRate: sr,
            bitDepth: bits,
            timestamps: manifestTimestamps(manifest),
            savedAt: manifest.savedAt || null,
            journalStatus,
            storage
          });
        }
      }
    }

    // opts.open === false: only read it (a download), without making it the session the DAW works on.
    async function loadVaultSession(sessionDate, sessionUid, overrideRoot, opts = {}) {
      const open = opts.open !== false;
      if (open && isSessionBeingRecorded(sessionDate, sessionUid)) {
        throw new Error("This session is being recorded right now. Open it after Stop Recording.");
      }
      let sessDir = null;
      let sawRecordings = false;
      for (const { root } of await getVaultRoots(overrideRoot)) {
        const recDir = await getRecordingsDirFromRoot(root);
        if (!recDir) continue;
        sawRecordings = true;
        try {
          const dateDir = await recDir.getDirectoryHandle(sessionDate, { create: false });
          sessDir = await dateDir.getDirectoryHandle(sessionUid, { create: false });
          break;
        } catch (_) { }
      }
      if (!sessDir) {
        throw new Error(
          sawRecordings
            ? `Recording ${sessionDate}/${sessionUid} was not found in the SSD folder or the default vault.`
            : "No recordings directory found in the SSD folder or the default vault."
        );
      }
      if (open) {
        dawSession = { sessionDate, sessionUid, dir: sessDir };
        lastSessionUid = sessionUid;
      }
      try {
        await recoverSessionFiles(sessDir, sessionUid);
      } catch (_) { }
      const sessionStorage = sessDir.isBridgeStorage ? "bridge_folder" : (selectedDirHandle ? "user_folder" : "opfs_vault");

      const manifest =
        (await readVaultJsonSafe(sessDir, "project.json")) ||
        (await readVaultJsonSafe(sessDir, "project.checkpoint.json")) ||
        {};
      const sampleRate = Number(manifest.sampleRate) || 48000;
      const bitDepth = Number(manifest.bitDepth) || 24;
      const kbps = Number(manifest.publishBitrateKbps) || 192;

      const dryCh1File = await repairWavFileIfNeeded(sessDir, "Ch1_Vocals_DRY.wav", sampleRate, bitDepth);
      const dryCh2File = await repairWavFileIfNeeded(sessDir, "Ch2_Instruments_DRY.wav", sampleRate, bitDepth);

      let masterFile = null;
      try {
        // Read on demand in the bridge's folder: a two-hour stream copy is hundreds of MB.
        const mfh = await sessDir.getFileHandle("Live_Reference.mp3", { create: false });
        const mf = typeof mfh.getLazyFile === "function" ? await mfh.getLazyFile() : await mfh.getFile();
        if (mf && mf.size > 0) masterFile = mf;
      } catch (_) { }

      const ch1Bytes = dryCh1File ? Math.max(0, dryCh1File.size - 44) : 0;
      const ch2Bytes = dryCh2File ? Math.max(0, dryCh2File.size - 44) : 0;
      const maxDataBytes = Math.max(ch1Bytes, ch2Bytes);
      const durationSeconds =
        Number(manifest.durationSeconds) ||
        (maxDataBytes > 0 ? Math.max(1, Math.round(maxDataBytes / (sampleRate * (bitDepth / 8)))) : 0);

      const fallbackDownloads = [];
      if (dryCh1File) {
        fallbackDownloads.push({
          label: "Ch 1 Vocals Dry WAV",
          filename: `${sessionDate}_Ch1_Vocals_DRY.wav`,
          blob: dryCh1File
        });
      }
      if (dryCh2File) {
        fallbackDownloads.push({
          label: "Ch 2 Instruments Dry WAV",
          filename: `${sessionDate}_Ch2_Instruments_DRY.wav`,
          blob: dryCh2File
        });
      }
      if (masterFile) {
        fallbackDownloads.push({
          label: `Live Reference (${kbps} kbps MP3)`,
          filename: `${sessionDate}_Live_Reference_${kbps}k.mp3`,
          blob: masterFile
        });
      }

      return {
        sessionUid,
        projectUid: sessionUid,
        sessionDate,
        sampleRate,
        bitDepth,
        durationSeconds,
        dryCh1Bytes: ch1Bytes,
        dryCh2Bytes: ch2Bytes,
        masterBytes: masterFile ? masterFile.size : 0,
        dryCh1File,
        dryCh2File,
        masterFile,
        timestamps: manifestTimestamps(manifest),
        storageBackend: sessionStorage,
        stemsRecordedBy: manifest.stemsRecordedBy || null,
        stemsBitExact: manifest.stemsBitExact == null ? null : Boolean(manifest.stemsBitExact),
        savedToDefaultVault: true, // already stored on this laptop (read by the page-leave guard)
        recoveredFromVault: true,
        vaultPath: `BhajanPlanner/Recordings/${sessionDate}/${sessionUid}`,
        verified: Boolean(dryCh1File || dryCh2File || masterFile),
        fallbackDownloads
      };
    }

    async function getBaseDirFromRoot(rootHandle) {
      if (!rootHandle || typeof rootHandle.getDirectoryHandle !== "function") return null;
      const rootLower = String(rootHandle.name || "").trim().toLowerCase();
      return rootLower === "bhajanplanner" ? rootHandle : rootHandle.getDirectoryHandle("BhajanPlanner", { create: false });
    }

    async function copyDirectoryInto(src, dst) {
      for (const [name, handle] of await iterDirEntries(src)) {
        if (!handle) continue;
        if (handle.kind === "directory") {
          await copyDirectoryInto(handle, await dst.getDirectoryHandle(name, { create: true }));
          continue;
        }
        const file = await handle.getFile();
        const out = await dst.getFileHandle(name, { create: true });
        const wr = await out.createWritable();
        // piece by piece: a stem is a gigabyte
        for (let off = 0; off < file.size; off += 8 * 1024 * 1024) {
          await wr.write(new Uint8Array(await file.slice(off, Math.min(file.size, off + 8 * 1024 * 1024)).arrayBuffer()));
        }
        await wr.close();
        const copied = await out.getFile();
        if (copied.size !== file.size) throw new Error(`${name} was not copied completely.`);
      }
    }

    /**
     * "Delete" moves the session into BhajanPlanner/Deleted/<date>/<uid> on the same disk: nothing is
     * erased, and it can be moved back. The session being recorded or streamed is refused. Returns
     * { movedTo } or false when the session is not found.
     */
    async function deleteVaultSession(sessionDate, sessionUid, overrideRoot) {
      if (isSessionBeingWritten(sessionUid)) {
        throw new Error("This session is being recorded or streamed right now: it cannot be deleted.");
      }
      let found = null;
      for (const { root } of await getVaultRoots(overrideRoot)) {
        const recDir = await getRecordingsDirFromRoot(root);
        if (!recDir) continue;
        try {
          const dateDir = await recDir.getDirectoryHandle(sessionDate, { create: false });
          const sessDir = await dateDir.getDirectoryHandle(sessionUid, { create: false });
          found = { root, recDir, dateDir, sessDir };
          break;
        } catch (_) { }
      }
      if (!found) return false;
      if (dawSession && sameSession(dawSession, sessionDate, sessionUid)) dawSession = null;
      journalCache.delete(`${sessionDate}/${sessionUid}`);
      // The bridge moves the folder on the laptop's disk in one step.
      if (found.root.isBridgeStorage && typeof found.root.trashSession === "function") {
        const res = await found.root.trashSession(sessionDate, sessionUid);
        return { movedTo: res && Array.isArray(res.path) ? res.path.join("/") : `Deleted/${sessionDate}/${sessionUid}` };
      }
      const base = await getBaseDirFromRoot(found.root);
      const deletedDate = await (await base.getDirectoryHandle("Deleted", { create: true })).getDirectoryHandle(sessionDate, { create: true });
      const taken = new Set((await iterDirEntries(deletedDate)).map(([n]) => n));
      let name = sessionUid;
      for (let n = 2; taken.has(name); n += 1) name = `${sessionUid}_${n}`;
      let moved = false;
      if (typeof found.sessDir.move === "function") {
        try {
          await found.sessDir.move(deletedDate, name);
          moved = true;
        } catch (_) { }
      }
      if (!moved) {
        // No move here: copy, check every file's size, and only then remove the original.
        await copyDirectoryInto(found.sessDir, await deletedDate.getDirectoryHandle(name, { create: true }));
        await found.dateDir.removeEntry(sessionUid, { recursive: true });
      }
      try {
        if ((await iterDirEntries(found.dateDir)).length === 0) await found.recDir.removeEntry(sessionDate, { recursive: false });
      } catch (_) { }
      return { movedTo: `Deleted/${sessionDate}/${name}` };
    }

    return {
      isFileSystemApiSupported,
      isOpfsVaultSupported,
      setTestOpfsRoot,
      setBridgeStorageRoot,
      getBridgeStorageInfo,
      pickDirectory,
      restoreSavedDirectory,
      getDirectoryName,
      getStorageSummary,
      getState,
      isRecording,
      getStats,
      getDiskEstimate,
      buildStructuredR2Key: Uploads.buildStructuredR2Key,
      writeFileInSessionDir,
      saveArtifactFile: writeFileInSessionDir,
      openSessionForEditing,
      getOpenSession,
      closeSession,
      planTake,
      noteFreeSpace,
      sessionJournal,
      sessionJournalProblems,
      openArtifactWriter,
      removeArtifactFile,
      readFileFromSessionDir,
      saveWaveformCache,
      loadWaveformCache,
      getPendingUploads: Uploads.getPendingUploads,
      computeSha256Hex: Uploads.computeSha256Hex,
      startRecording,
      pushDryPcm,
      updateExternalStemProgress,
      adoptExternalRecording,
      stopRecording,
      isStreamCopyActive,
      startStreamCopy,
      pushStreamChunk,
      getStreamCopyStats,
      stopStreamCopy,
      recoverSessionFiles,
      assertFinalAudioUpload: Uploads.assertFinalAudioUpload,
      repairWavFileIfNeeded,
      listVaultSessions,
      loadVaultSession,
      deleteVaultSession,
      isSessionBeingWritten,
      uploadFileToR2AndPublish: Uploads.uploadFileToR2AndPublish,
      retryPendingUploads: Uploads.retryPendingUploads
    };
  });
