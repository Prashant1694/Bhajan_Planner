// Behaviour tests for the Phase 1 studio rules:
//  - raw stems are written in committed segments and survive a crash (recovered on next load)
//  - the live stream copy is saved byte-exact on the SSD and shares the recording's session folder
//  - only a final rendered master can be uploaded, directly to R2 (no byte proxy through the server)
/* global Blob, File, Response, setImmediate */
const test = require("node:test");
const assert = require("node:assert/strict");
const { dawSource } = require("./helpers/studioSources");
const path = require("node:path");

const RECORDER_PATH = path.join(__dirname, "../public/js/live-stream-recorder.js");

function freshRecorder() {
  delete require.cache[require.resolve(RECORDER_PATH)];
  return require(RECORDER_PATH);
}

// Minimal OPFS / File System Access mock. Like Chromium, a writable only replaces the file on close(),
// so anything written to a stream that is never closed is lost, which is exactly what a crash does.
function makeFile(name, bytes) {
  const blob = new Blob([bytes]);
  return {
    name,
    size: bytes.byteLength,
    type: name.endsWith(".wav") ? "audio/wav" : name.endsWith(".mp3") ? "audio/mpeg" : "application/json",
    arrayBuffer: () => blob.arrayBuffer(),
    text: () => blob.text(),
    slice: (a, b) => blob.slice(a, b)
  };
}

function makeFileHandle(name) {
  const ref = { buf: new Uint8Array(0) };
  return {
    kind: "file",
    name,
    ref,
    async getFile() {
      return makeFile(name, ref.buf);
    },
    async createWritable(opts = {}) {
      let working = opts.keepExistingData ? ref.buf.slice() : new Uint8Array(0);
      let cursor = 0;
      return {
        async write(chunk) {
          let pos = cursor;
          let payload = chunk;
          if (chunk && typeof chunk === "object" && chunk.type === "write") {
            pos = Number(chunk.position) || 0;
            payload = chunk.data;
          }
          const u8 = typeof payload === "string"
            ? new Uint8Array(Buffer.from(payload, "utf8"))
            : payload instanceof Uint8Array ? payload : new Uint8Array(payload);
          if (pos + u8.byteLength > working.byteLength) {
            const grown = new Uint8Array(pos + u8.byteLength);
            grown.set(working, 0);
            working = grown;
          }
          working.set(u8, pos);
          cursor = pos + u8.byteLength;
        },
        async close() {
          ref.buf = working;
        }
      };
    }
  };
}

function makeDir(name) {
  const map = new Map();
  return {
    kind: "directory",
    name,
    map,
    async getDirectoryHandle(child, opts = {}) {
      const cur = map.get(child);
      if (cur && cur.kind === "directory") return cur;
      if (!opts.create) throw new Error(`NotFound: ${child}`);
      const d = makeDir(child);
      map.set(child, d);
      return d;
    },
    async getFileHandle(child, opts = {}) {
      const cur = map.get(child);
      if (cur && cur.kind === "file") return cur;
      if (!opts.create) throw new Error(`NotFound: ${child}`);
      const f = makeFileHandle(child);
      map.set(child, f);
      return f;
    },
    async removeEntry(child) {
      map.delete(child);
    },
    async *entries() {
      for (const pair of map.entries()) yield pair;
    }
  };
}

async function sessionDir(root, date, uid) {
  const rec = await (await root.getDirectoryHandle("BhajanPlanner")).getDirectoryHandle("Recordings");
  return (await rec.getDirectoryHandle(date)).getDirectoryHandle(uid);
}

async function settle(predicate, max = 500) {
  for (let i = 0; i < max; i++) {
    if (await predicate()) return true;
    await new Promise((r) => setImmediate(r));
  }
  return false;
}

function ramp(n, offset = 0) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = Math.sin((i + offset) * 0.01) * 0.5;
  return a;
}

// 8 kHz / 16-bit keeps the test light: 16,000 B/s, so one 30 s segment = 480,000 bytes = 240,000 samples.
const SR = 8000;
const SEGMENT_BYTES = SR * 2 * 30;

test("raw stems survive a crash: committed segments are rebuilt into valid WAVs on next load", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  const started = await rec.startRecording({ sessionDate: "2026-11-27", sampleRate: SR, bitDepth: 16 });
  const uid = started.sessionUid;
  const dir = await sessionDir(root, "2026-11-27", uid);

  // 300,000 samples per channel = one full committed segment + an open (uncommitted) second segment.
  for (let off = 0; off < 300000; off += 10000) {
    rec.pushDryPcm(ramp(10000, off), ramp(10000, off + 7), off + 10000);
  }
  const committed = await settle(async () => {
    try {
      const parts = await dir.getDirectoryHandle("Ch1_Vocals_DRY.wav.parts");
      const p1 = await parts.getFileHandle("000001.part");
      return p1.ref.buf.byteLength === SEGMENT_BYTES;
    } catch {
      return false;
    }
  });
  assert.ok(committed, "first 30 s segment must be committed to disk while recording");

  // Crash: the page dies without stopRecording(). A new page load gets a fresh module instance.
  const afterCrash = freshRecorder();
  afterCrash.setTestOpfsRoot(root);
  const sessions = await afterCrash.listVaultSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionUid, uid);
  assert.ok(sessions[0].hasCh1 && sessions[0].hasCh2);

  for (const name of ["Ch1_Vocals_DRY.wav", "Ch2_Instruments_DRY.wav"]) {
    const wav = new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
    const view = new DataView(wav.buffer);
    assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
    assert.equal(view.getUint32(24, true), SR);
    assert.equal(view.getUint16(34, true), 16);
    assert.equal(view.getUint32(40, true), SEGMENT_BYTES, `${name} declares exactly the committed audio`);
    assert.equal(wav.byteLength, 44 + SEGMENT_BYTES);
    assert.ok(!dir.map.has(`${name}.parts`), "parts folder is removed after a verified rebuild");
  }
  afterCrash.setTestOpfsRoot(null);
});

test("crash while recording into a chosen SSD folder: that folder is listed and its stems rebuilt", async () => {
  const opfs = makeDir("opfs-root");
  const folder = makeDir("MandirRecordings");
  const prevPicker = globalThis.showDirectoryPicker;
  globalThis.showDirectoryPicker = async () => folder;
  try {
    const rec = freshRecorder();
    rec.setTestOpfsRoot(opfs);
    await rec.pickDirectory();
    const started = await rec.startRecording({ sessionDate: "2026-11-27", sampleRate: SR, bitDepth: 16 });
    assert.equal(rec.getState().storageBackend, "user_folder");
    const dir = await sessionDir(folder, "2026-11-27", started.sessionUid);
    for (let off = 0; off < 300000; off += 10000) {
      rec.pushDryPcm(ramp(10000, off), ramp(10000, off + 7), off + 10000);
    }
    const committed = await settle(async () => {
      try {
        const parts = await dir.getDirectoryHandle("Ch1_Vocals_DRY.wav.parts");
        return (await parts.getFileHandle("000001.part")).ref.buf.byteLength === SEGMENT_BYTES;
      } catch {
        return false;
      }
    });
    assert.ok(committed, "segment committed inside the chosen folder");

    // Crash, reload, folder permission restored (pickDirectory stands in for restoreSavedDirectory).
    const afterCrash = freshRecorder();
    afterCrash.setTestOpfsRoot(opfs);
    await afterCrash.pickDirectory();
    const sessions = await afterCrash.listVaultSessions();
    assert.equal(sessions.length, 1, "the folder session is offered for recovery, not only the OPFS vault");
    assert.equal(sessions[0].storage, "user_folder");
    const loaded = await afterCrash.loadVaultSession("2026-11-27", started.sessionUid);
    assert.equal(loaded.dryCh1File.size, 44 + SEGMENT_BYTES);
    assert.equal(loaded.dryCh2File.size, 44 + SEGMENT_BYTES);
    assert.ok(!dir.map.has("Ch1_Vocals_DRY.wav.parts"));
    afterCrash.setTestOpfsRoot(null);
  } finally {
    globalThis.showDirectoryPicker = prevPicker;
  }
});

test("normal stop: stems are stitched sample-exact and the parts folder is cleaned up", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  await rec.startRecording({ sessionDate: "2026-11-27", sampleRate: SR, bitDepth: 16 });
  const samples = 250000;
  for (let off = 0; off < samples; off += 5000) {
    rec.pushDryPcm(ramp(5000, off), ramp(5000, off + 3), off + 5000);
  }
  const res = await rec.stopRecording([]);
  assert.equal(res.verified, true);
  assert.equal(res.dryCh1File.size, 44 + samples * 2);
  assert.equal(res.dryCh2File.size, 44 + samples * 2);
  assert.equal(res.masterFile, null, "recording never produces a processed-mix file of its own");
  const dir = await sessionDir(root, "2026-11-27", res.sessionUid);
  assert.ok(!dir.map.has("Ch1_Vocals_DRY.wav.parts"));
  const manifest = JSON.parse(await (await (await dir.getFileHandle("project.json")).getFile()).text());
  assert.equal(manifest.stemsAreRaw, true);
  rec.setTestOpfsRoot(null);
});

test("live stream copy: exact broadcast bytes saved on the SSD in the same session as the stems", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);

  const copy = await rec.startStreamCopy({ sessionDate: "2026-11-27", bitrateKbps: 128 });
  assert.equal(rec.isStreamCopyActive(), true);
  await rec.startRecording({ sessionDate: "2026-11-27", sampleRate: SR, bitDepth: 16 });
  assert.equal(rec.getState().projectUid, copy.sessionUid, "stems join the live session folder");

  const chunks = [];
  for (let i = 0; i < 40; i++) {
    const c = new Uint8Array(1500).fill(i);
    chunks.push(c);
    rec.pushStreamChunk(c);
  }
  rec.pushDryPcm(ramp(4000), ramp(4000, 1), 4000);

  const live = await rec.stopStreamCopy();
  const stems = await rec.stopRecording([]);
  assert.equal(live.savedToDisk, true);
  assert.equal(live.bytes, 40 * 1500);
  const expected = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  assert.ok(Buffer.from(await live.file.arrayBuffer()).equals(expected), "stream copy is byte-identical");
  assert.equal(stems.masterFile && stems.masterFile.size, expected.length, "recording result links the stream copy");

  const sessions = await rec.listVaultSessions();
  assert.equal(sessions.length, 1);
  assert.ok(sessions[0].hasCh1 && sessions[0].hasCh2 && sessions[0].hasMaster);
  rec.setTestOpfsRoot(null);
});

test("upload guard: raw stems, live copy and non-final roles are refused before any network call", async () => {
  const rec = freshRecorder();
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    throw new Error("network must not be used");
  };
  try {
    for (const name of [
      "Ch1_Vocals_DRY.wav",
      "2026-11-27_Ch2_Instruments_DRY.wav",
      "Live_Reference.mp3",
      "2026-11-27_Live_Stream_320k.mp3".replace("Stream", "Ref"),
      "project.json"
    ]) {
      const file = new File([new Uint8Array(10)], name);
      await assert.rejects(
        rec.uploadFileToR2AndPublish({ file, sessionDate: "2026-11-27", csrfToken: "t" }),
        /SSD|supported audio/
      );
    }
    await assert.rejects(
      rec.uploadFileToR2AndPublish({
        file: new File([new Uint8Array(10)], "final-master.mp3"),
        sessionDate: "2026-11-27",
        artifactRole: "live_ref",
        csrfToken: "t"
      }),
      /final rendered master/
    );
    assert.equal(calls.length, 0);
    assert.doesNotThrow(() => rec.assertFinalAudioUpload(new File([], "2026-11-27_Edited_Master.flac"), "final_master"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("final master upload goes browser -> R2 directly (multipart via presigned parts) and links timestamps", async () => {
  const rec = freshRecorder();
  const calls = [];
  const origFetch = globalThis.fetch;
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  let publishBody = null;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || "GET" });
    if (u.endsWith("/r2/upload-init")) return json({ success: true, mode: "multipart", uploadId: "u1", key: "recordings/2026-11-27/s1/final-master.mp3" });
    if (u.endsWith("/r2/presign")) {
      const b = JSON.parse(opts.body);
      return json({ success: true, url: `https://r2.example/obj?part=${b.partNumber || 0}`, key: b.key, publicUrl: "https://cdn.example/final-master.mp3" });
    }
    if (u.startsWith("https://r2.example/")) return new Response("", { status: 200, headers: { ETag: `"etag-${u.split("=")[1]}"` } });
    if (u.endsWith("/r2/upload-complete")) return json({ success: true, publicUrl: "https://cdn.example/final-master.mp3" });
    if (u.endsWith("/r2/publish")) {
      publishBody = JSON.parse(opts.body);
      return json({ success: true, audio: { title: "t" }, timestampCount: 2 });
    }
    throw new Error(`unexpected ${u}`);
  };
  try {
    const big = new File([new Uint8Array(9 * 1024 * 1024)], "2026-11-27_Edited_Master_320k.mp3", { type: "audio/mpeg" });
    const timestamps = [
      { bhajan_title: "Ganesha Sharanam", start_seconds: 12, submission_id: 5 },
      { bhajan_title: "Govinda Hare", start_seconds: 300, submission_id: 6 }
    ];
    const out = await rec.uploadFileToR2AndPublish({
      file: big,
      sessionDate: "2026-11-27",
      sessionUid: "s1",
      title: "Session",
      durationSeconds: 600,
      timestamps,
      csrfToken: "t"
    });
    assert.equal(out.success, true);
    assert.ok(!calls.some((c) => c.url.includes("upload-part")), "no audio bytes are sent through the server");
    assert.equal(calls.filter((c) => c.method === "PUT" && c.url.startsWith("https://r2.example/")).length, 2);
    assert.equal(publishBody.artifact_role, "final_master");
    assert.equal(publishBody.session_date, "2026-11-27");
    assert.deepEqual(publishBody.timestamps, timestamps);

    // Without an exposed ETag (bucket CORS not configured) the upload fails loudly instead of falling back.
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.startsWith("https://r2.example/")) return new Response("", { status: 200 });
      if (u.endsWith("/r2/upload-init")) return json({ success: true, uploadId: "u2", key: "k/final-master.mp3" });
      if (u.endsWith("/r2/presign")) return json({ success: true, url: "https://r2.example/obj?part=1", key: "k/final-master.mp3" });
      if (u.endsWith("/r2/upload-abort")) return json({ success: true });
      throw new Error(`unexpected ${u} ${opts.method}`);
    };
    await assert.rejects(
      rec.uploadFileToR2AndPublish({ file: big, sessionDate: "2026-11-27", sessionUid: "s1", csrfToken: "t" }),
      /ETag/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("recording manifest and DAW project are separate files; older overwritten sessions keep their timestamps", async () => {
  const dawUi = dawSource();
  assert.ok(dawUi.includes('const DAW_PROJECT_FILENAME = "daw-project.json"'));
  assert.ok(!dawUi.includes('saveArtifactFile("project.json"'), "the DAW must not overwrite the recording manifest");

  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  await rec.startRecording({ sessionDate: "2026-11-27", sampleRate: SR, bitDepth: 16 });
  rec.pushDryPcm(ramp(4000), ramp(4000, 1), 4000);
  const res = await rec.stopRecording([]);

  // A session from an older build, where the DAW project replaced project.json (markers, no timestamps).
  const dir = await sessionDir(root, "2026-11-27", res.sessionUid);
  const fh = await dir.getFileHandle("project.json", { create: true });
  const wr = await fh.createWritable();
  await wr.write(JSON.stringify({
    schemaVersion: "2.0",
    sessionDate: "2026-11-27",
    tracks: [],
    markers: [{ bhajan_title: "Om Namah Shivaya", start_seconds: 12, submission_id: 4 }]
  }));
  await wr.close();

  const sessions = await rec.listVaultSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].timestamps[0].bhajan_title, "Om Namah Shivaya");
  const loaded = await rec.loadVaultSession("2026-11-27", res.sessionUid);
  assert.equal(loaded.timestamps.length, 1);
  rec.setTestOpfsRoot(null);
});
