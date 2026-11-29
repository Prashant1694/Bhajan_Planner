// The recordings folder through the real local audio bridge (scripts/local_asio_bridge.py --test-source):
// the browser's folder handles over the storage channel, the recorder using that folder as its default
// root, stems recorded bit-exact by the bridge, and a page adopting a recording the bridge kept running.
// Skips where the bridge cannot run (non-Windows hosts, no Python).
/* global WebSocket, File */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const { spawn } = require("node:child_process");

const BRIDGE = path.join(__dirname, "../scripts/local_asio_bridge.py");
const RECORDER_PATH = path.join(__dirname, "../public/js/live-stream-recorder.js");
const Storage = require("../public/js/live-stream-bridge-storage.js");

const { bridgePython } = require("./helpers/python");

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function freshRecorder() {
  delete require.cache[require.resolve(RECORDER_PATH)];
  return require(RECORDER_PATH);
}

// The bridge test source: CH2 is xorshift32 noise, CH1 a 48-sample triangle, both 16-bit values.
function noise(count) {
  let x = 0x2545f491;
  const out = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    out[i] = ((x >>> 16) - 32768) >> 3;
  }
  return out;
}
const tri = (n) => {
  const ph = n % 48;
  return (ph < 24 ? ph : 48 - ph) * 1365 - 16380;
};
function pcm24(buf) {
  const declared = buf.readUInt32LE(40);
  const out = new Int32Array(declared / 3);
  for (let i = 0; i < out.length; i++) {
    let v = buf[44 + i * 3] | (buf[45 + i * 3] << 8) | (buf[46 + i * 3] << 16);
    if (v & 0x800000) v |= ~0xffffff;
    out[i] = v;
  }
  return out;
}
async function fileBuffer(file) {
  return Buffer.from(await file.arrayBuffer());
}

const py = typeof WebSocket === "function" ? bridgePython() : null;

test("bridge recordings folder: handles, recorder default root, bit-exact bridge stems, adopt", { skip: py ? false : "needs Windows + Python + global WebSocket" }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bp-bridge-storage-"));
  const port = await freePort();
  const proc = spawn(py, ["-B", "-u", BRIDGE, "--test-source", "--device", "test:source", "--port", String(port), "--recordings-dir", path.join(tmp, "rec"), "--no-origin-prompt"], {
    env: Object.assign({}, process.env, { APPDATA: tmp }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  proc.stdout.on("data", (d) => (out += d));
  proc.stderr.on("data", (d) => (out += d));
  t.after(() => {
    proc.kill();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { }
  });
  const started = Date.now();
  while (!/WebSocket listening/.test(out)) {
    if (Date.now() - started > 30000) assert.fail(`bridge did not start:\n${out}`);
    await new Promise((r) => setTimeout(r, 100));
  }

  const storage = Storage.createBridgeStorage({ url: `ws://127.0.0.1:${port}/?mode=storage`, WebSocketImpl: WebSocket });
  const info = await storage.connect();
  assert.ok(info.storage.path.endsWith("BhajanPlanner"));
  const root = storage.rootHandle();
  assert.equal(root.name, "BhajanPlanner");

  await t.test("folder handles behave like a picked folder (commit on close)", async () => {
    const rec = await root.getDirectoryHandle("Recordings");
    const d = await (await rec.getDirectoryHandle("2026-11-01", { create: true })).getDirectoryHandle("h1", { create: true });
    await assert.rejects(() => d.getFileHandle("missing.json"), (e) => e.name === "NotFoundError");
    const fh = await d.getFileHandle("notes.json", { create: true });
    const w = await fh.createWritable();
    await w.write("hello");
    await w.write({ type: "write", position: 5, data: new Uint8Array([33]) });
    assert.equal((await fh.getFile()).size, 0, "nothing visible before close()");
    await w.close();
    assert.equal(await (await fh.getFile()).text(), "hello!");
    const w2 = await fh.createWritable({ keepExistingData: true });
    await w2.write({ type: "write", position: 0, data: "J" });
    await w2.close();
    assert.equal(await (await fh.getFile()).text(), "Jello!");
    assert.equal(await fh.getSize(), 6);
    const names = [];
    for await (const [name] of d.entries()) names.push(name);
    assert.deepEqual(names, ["notes.json"], "swap files never show");
    await d.removeEntry("notes.json");
    await assert.rejects(() => d.getFileHandle("notes.json"), (e) => e.name === "NotFoundError");
  });

  await t.test("recorder: the bridge folder is the default root when no folder is picked", async () => {
    const rec = freshRecorder();
    rec.setTestOpfsRoot(null);
    rec.setBridgeStorageRoot(root, info.storage);
    assert.equal(rec.getStorageSummary().mode, "bridge_folder");
    await rec.startRecording({ sessionDate: "2026-11-02", sampleRate: 8000, bitDepth: 16 });
    const ramp = Float32Array.from({ length: 8000 }, (_, i) => Math.sin(i * 0.01) * 0.5);
    for (let k = 0; k < 4; k++) rec.pushDryPcm(ramp, ramp, (k + 1) * 8000);
    const res = await rec.stopRecording([]);
    assert.equal(res.storageBackend, "bridge_folder");
    assert.equal(res.verified, true);
    assert.equal(res.dryCh1File.size, 44 + 4 * 8000 * 2);
    assert.deepEqual(res.fallbackDownloads, [], "files are already visible on the SSD: no Downloads copy");
    const sessions = await rec.listVaultSessions();
    const s = sessions.find((x) => x.sessionUid === res.sessionUid);
    assert.ok(s && s.storage === "bridge_folder" && s.hasCh1 && s.hasCh2);
  });

  await t.test("bridge stems: recorded by the bridge, bit-exact, picked up by the recorder at stop", async () => {
    const rec = freshRecorder();
    rec.setTestOpfsRoot(null);
    rec.setBridgeStorageRoot(root, info.storage);
    const st = await rec.startRecording({ sessionDate: "2026-11-03", externalStems: true, sampleRate: 48000, bitDepth: 24 });
    const uid = rec.getState().projectUid;
    const started = await storage.recordStart("2026-11-03", uid);
    assert.equal(started.recording.state, "recording");
    rec.pushDryPcm(new Float32Array(512), new Float32Array(512), 512); // ignored: the bridge owns the stems
    await new Promise((r) => setTimeout(r, 1200));
    const status = (await storage.recordStatus()).recording;
    rec.updateExternalStemProgress(status);
    assert.ok(rec.getStats().elapsedSampleSeconds > 0.5);
    const stopped = (await storage.recordStop()).recording;
    rec.updateExternalStemProgress(Object.assign({ bitExact: true }, stopped));
    const res = await rec.stopRecording([]);
    assert.ok(st);
    assert.equal(res.stemsRecordedBy, "bridge");
    assert.equal(res.stemsBitExact, true);
    assert.equal(res.verified, true);
    const c1 = pcm24(await fileBuffer(res.dryCh1File));
    const c2 = pcm24(await fileBuffer(res.dryCh2File));
    assert.equal(c1.length, stopped.frames);
    assert.equal(c2.length, stopped.frames);
    const seq = noise(48000 * 30);
    const first = Array.from(c2.slice(0, 6), (v) => v / 256);
    let n0 = -1;
    for (let i = 0; i < seq.length - 6 && n0 < 0; i++) {
      if (seq[i] === first[0] && seq[i + 1] === first[1] && seq[i + 2] === first[2] && seq[i + 3] === first[3]) n0 = i;
    }
    assert.ok(n0 >= 0, "CH2 found in the source sequence");
    for (let i = 0; i < c2.length; i++) {
      if (c2[i] !== seq[n0 + i] * 256) assert.fail(`CH2 differs at ${i}`);
      if (c1[i] !== tri(n0 + i) * 256) assert.fail(`CH1 differs at ${i}`);
    }
    const manifest = JSON.parse(await (await (await (await (await (await root.getDirectoryHandle("Recordings")).getDirectoryHandle("2026-11-03")).getDirectoryHandle(uid)).getFileHandle("project.json")).getFile()).text());
    assert.equal(manifest.stemsRecordedBy, "bridge");
    // The studio relies on this to move on to the next take number: a folder that holds a take is refused.
    await assert.rejects(() => storage.recordStart("2026-11-03", uid), (e) => e.bridgeCode === "exists");
    assert.equal(pcm24(await fileBuffer(await (await (await (await (await root.getDirectoryHandle("Recordings")).getDirectoryHandle("2026-11-03")).getDirectoryHandle(uid)).getFileHandle("Ch1_Vocals_DRY.wav")).getFile())).length, stopped.frames, "the first take is untouched");
  });

  await t.test("a new page adopts a recording the bridge kept running (browser crash)", async () => {
    const running = (await storage.recordStart("2026-11-04", "crashed_page_1")).recording;
    await new Promise((r) => setTimeout(r, 600));
    const rec = freshRecorder(); // the reloaded page
    rec.setTestOpfsRoot(null);
    rec.setBridgeStorageRoot(root, info.storage);
    await rec.adoptExternalRecording(Object.assign({}, running, (await storage.recordStatus()).recording));
    assert.equal(rec.isRecording(), true);
    const stopped = (await storage.recordStop()).recording;
    rec.updateExternalStemProgress(stopped);
    const res = await rec.stopRecording([]);
    assert.equal(res.sessionUid, "crashed_page_1");
    assert.equal(res.verified, true);
    assert.equal(res.dryCh1File.size, 44 + stopped.frames * 3);
  });

  await t.test("Phase 1: Delete moves to Deleted/, recovery adopts a part left as a swap, a failed commit is retried", async () => {
    const recDir = await root.getDirectoryHandle("Recordings");
    const writeFile = async (dir, name, bytes) => {
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(bytes);
      await w.close();
    };

    // Delete: one rename by the bridge; the stems are kept whole.
    const doomed = await (await recDir.getDirectoryHandle("2026-11-05", { create: true })).getDirectoryHandle("to_delete", { create: true });
    await writeFile(doomed, "Ch1_Vocals_DRY.wav", new Uint8Array(100).fill(1));
    const rec = freshRecorder();
    rec.setTestOpfsRoot(null);
    rec.setBridgeStorageRoot(root, info.storage);
    const moved = await rec.deleteVaultSession("2026-11-05", "to_delete");
    assert.equal(moved.movedTo, "Deleted/2026-11-05/to_delete");
    const kept = await (await (await (await root.getDirectoryHandle("Deleted")).getDirectoryHandle("2026-11-05")).getDirectoryHandle("to_delete")).getFileHandle("Ch1_Vocals_DRY.wav");
    assert.equal((await kept.getFile()).size, 100);
    await assert.rejects(() => recDir.getDirectoryHandle("2026-11-05"), (e) => e.name === "NotFoundError");

    // Crash recovery: part 2 was still being written (a swap file) when the page died.
    const sess = await (await recDir.getDirectoryHandle("2026-11-06", { create: true })).getDirectoryHandle("crashed", { create: true });
    const parts = await sess.getDirectoryHandle("Ch1_Vocals_DRY.wav.parts", { create: true });
    await writeFile(parts, "format.json", JSON.stringify({ kind: "wav", sampleRate: 8000, bitDepth: 16, numChannels: 1, bytesPerSecond: 16000, segmentBytes: 1000 }));
    await writeFile(parts, "000001.part", new Uint8Array(1000).fill(5));
    const open = await (await parts.getFileHandle("000002.part", { create: true })).createWritable();
    await open.write(new Uint8Array(600).fill(6)); // never closed
    assert.equal(await rec.recoverSessionFiles(sess, "crashed"), 1);
    const wav = Buffer.from(await (await (await sess.getFileHandle("Ch1_Vocals_DRY.wav")).getFile()).arrayBuffer());
    assert.equal(wav.length, 44 + 1600, "the part that was open at the crash is kept");
    assert.equal(wav.readUInt32LE(40), 1600);
    assert.ok(wav.subarray(44 + 1000).every((b) => b === 6));

    // A commit that fails because the bridge connection dropped succeeds when retried.
    const retryDir = await (await recDir.getDirectoryHandle("2026-11-07", { create: true })).getDirectoryHandle("retry", { create: true });
    // (A kind of file the studio writes: the bridge refuses others, audit P2.9.)
    const fh = await retryDir.getFileHandle("retry-probe.json", { create: true });
    const w = await fh.createWritable();
    await w.write(new Uint8Array(10).fill(3));
    storage.close();
    for (let i = 0; i < 100 && storage.isOpen(); i++) await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(() => w.close());
    await storage.connect();
    await w.close();
    assert.equal((await fh.getFile()).size, 10, "the bytes were in the swap file all along");
  });

  storage.close();
});
