// Phase 1 (stop data loss), the studio side:
//  P1.1 a second take never goes into the first take's folder (and never replaces its stems)
//  P1.2 "Delete" moves a session to Deleted/ and refuses the session being written
//  P1.5 the recording and the DAW each write only into their own session's folder
//  P1.7 a failed segment write or close keeps the audio (retried, else stitched from memory), and a
//       segment lost in a crash becomes silence of exactly its length: the stems stay aligned
//  P1.15 every project change bumps a revision (the autosave and "unsaved changes" compare it)
/* global Blob, setImmediate */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { dawSource, studioSource } = require("./helpers/studioSources");

const RECORDER_PATH = path.join(__dirname, "../public/js/live-stream-recorder.js");

function freshRecorder() {
  delete require.cache[require.resolve(RECORDER_PATH)];
  return require(RECORDER_PATH);
}

// File System Access mock: a writable replaces the file only on close(); `faults` can make a part's
// write or close fail, the way a full disk or a restarting bridge does.
const faults = { closeFails: new Set(), writeFails: new Set() };

function makeFile(name, bytes) {
  const blob = new Blob([bytes]);
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: () => blob.arrayBuffer(),
    text: () => blob.text(),
    slice: (a, b) => blob.slice(a, b)
  };
}

function makeFileHandle(name, dirName) {
  const ref = { buf: new Uint8Array(0) };
  const key = `${dirName}/${name}`;
  return {
    kind: "file",
    name,
    ref,
    async getFile() {
      return makeFile(name, ref.buf);
    },
    async createWritable() {
      let working = new Uint8Array(0);
      let broken = false;
      return {
        async write(chunk) {
          if (broken) throw new Error("stream is broken");
          if (faults.writeFails.has(key)) {
            faults.writeFails.delete(key);
            broken = true;
            throw new Error("QuotaExceededError: disk full");
          }
          const u8 = typeof chunk === "string" ? new Uint8Array(Buffer.from(chunk, "utf8")) : new Uint8Array(chunk.buffer ? chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) : chunk);
          const grown = new Uint8Array(working.byteLength + u8.byteLength);
          grown.set(working, 0);
          grown.set(u8, working.byteLength);
          working = grown;
        },
        async close() {
          if (broken) throw new Error("stream is broken");
          if (faults.closeFails.has(key)) {
            faults.closeFails.delete(key);
            broken = true;
            throw new Error("NotReadableError: the bridge went away");
          }
          ref.buf = working;
        },
        async abort() {
          broken = true;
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
      if (cur) throw new Error(`TypeMismatch: ${child}`);
      if (!opts.create) throw new Error(`NotFound: ${child}`);
      const d = makeDir(child);
      map.set(child, d);
      return d;
    },
    async getFileHandle(child, opts = {}) {
      const cur = map.get(child);
      if (cur && cur.kind === "file") return cur;
      if (cur) throw new Error(`TypeMismatch: ${child}`);
      if (!opts.create) throw new Error(`NotFound: ${child}`);
      const f = makeFileHandle(child, name);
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

async function readBytes(dir, name) {
  return new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
}

async function readJson(dir, name) {
  return JSON.parse(Buffer.from(await readBytes(dir, name)).toString("utf8"));
}

async function settle(predicate, max = 2000) {
  for (let i = 0; i < max; i++) {
    if (await predicate()) return true;
    await new Promise((r) => setImmediate(r));
  }
  return false;
}

// 8 kHz / 16-bit: 16,000 B/s, so one 30 s segment = 480,000 bytes = 240,000 samples.
const SR = 8000;
const SEGMENT_BYTES = SR * 2 * 30;

function block(n, offset) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = (((i + offset) % 97) - 48) / 32768; // exact 16-bit values
  return a;
}

function pcm16(f32) {
  const out = Buffer.alloc(f32.length * 2);
  for (let i = 0; i < f32.length; i++) out.writeInt16LE(Math.round(f32[i] * 32768), i * 2);
  return out;
}

async function record(rec, samples, step, ch2Offset = 5) {
  const want1 = [];
  const want2 = [];
  for (let off = 0; off < samples; off += step) {
    const a = block(step, off);
    const b = block(step, off + ch2Offset);
    rec.pushDryPcm(a, b, off + step);
    want1.push(pcm16(a));
    want2.push(pcm16(b));
  }
  return { want1: Buffer.concat(want1), want2: Buffer.concat(want2) };
}

test("P1.1: while live, the first take shares the stream copy's folder and every later take gets its own", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  const live = await rec.startStreamCopy({ sessionDate: "2026-11-28", bitrateKbps: 128 });
  rec.pushStreamChunk(new Uint8Array(3000).fill(7));

  await rec.startRecording({ sessionDate: "2026-11-28", sampleRate: SR, bitDepth: 16 });
  assert.equal(rec.getState().projectUid, live.sessionUid, "take 1 records next to the stream copy");
  const take1 = await record(rec, 16000, 4000);
  const res1 = await rec.stopRecording([]);
  const dir1 = await sessionDir(root, "2026-11-28", live.sessionUid);
  const stem1 = Buffer.from(await readBytes(dir1, "Ch1_Vocals_DRY.wav"));
  assert.ok(stem1.subarray(44).equals(take1.want1));

  const plan = rec.planTake("2026-11-28");
  assert.equal(plan.sessionUid, `${live.sessionUid}_take2`);
  await rec.startRecording({ sessionDate: "2026-11-28", sampleRate: SR, bitDepth: 16 });
  assert.equal(rec.getState().projectUid, `${live.sessionUid}_take2`, "take 2 gets a folder of its own");
  const take2 = await record(rec, 8000, 4000, 9);
  const res2 = await rec.stopRecording([]);
  assert.notEqual(res2.sessionUid, res1.sessionUid);

  assert.ok(Buffer.from(await readBytes(dir1, "Ch1_Vocals_DRY.wav")).equals(stem1), "take 1's stems are untouched");
  const dir2 = await sessionDir(root, "2026-11-28", `${live.sessionUid}_take2`);
  assert.ok(Buffer.from(await readBytes(dir2, "Ch2_Instruments_DRY.wav")).subarray(44).equals(take2.want2));
  const manifest2 = await readJson(dir2, "project.json");
  assert.deepEqual(manifest2.liveReferenceSession, { sessionDate: "2026-11-28", sessionUid: live.sessionUid });

  // The DAW opening take 2 finds the stream copy in take 1's folder through that link.
  await rec.stopStreamCopy();
  await rec.openSessionForEditing("2026-11-28", res2.sessionUid);
  const copy = await rec.readFileFromSessionDir("Live_Reference.mp3");
  assert.equal(copy && copy.size, 3000);
  rec.setTestOpfsRoot(null);
});

test("P1.1: a folder that holds a take is never recorded into again", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  await rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "fixed_uid", sampleRate: SR, bitDepth: 16 });
  await record(rec, 4000, 4000);
  await rec.stopRecording([]);
  const dir = await sessionDir(root, "2026-11-28", "fixed_uid");
  const before = Buffer.from(await readBytes(dir, "Ch1_Vocals_DRY.wav"));
  await assert.rejects(
    rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "fixed_uid", sampleRate: SR, bitDepth: 16 }),
    /already holds a recording/
  );
  assert.equal(rec.isRecording(), false);
  assert.ok(Buffer.from(await readBytes(dir, "Ch1_Vocals_DRY.wav")).equals(before));
  rec.setTestOpfsRoot(null);
});

test("P1.5: the recording writes only into its own folder while the DAW works on another session", async () => {
  globalThis.LiveStreamSessionJournal = require("../public/js/live-stream-session-journal.js");
  try {
    const root = makeDir("opfs-root");
    const rec = freshRecorder();
    rec.setTestOpfsRoot(root);
    // Session A exists and is open in the DAW.
    await rec.startRecording({ sessionDate: "2026-11-21", sessionUid: "session_A", sampleRate: SR, bitDepth: 16 });
    await record(rec, 4000, 4000);
    await rec.stopRecording([]);
    await rec.loadVaultSession("2026-11-21", "session_A");
    assert.deepEqual(rec.getOpenSession(), { sessionDate: "2026-11-21", sessionUid: "session_A" });

    // Recording session B starts: the DAW keeps working on A.
    await rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "session_B", sampleRate: SR, bitDepth: 16 });
    await record(rec, 4000, 4000);
    assert.equal(await rec.writeFileInSessionDir("daw-project.json", "{\"from\":\"daw\"}"), true);
    await assert.rejects(rec.loadVaultSession("2026-11-28", "session_B"), /being recorded/);
    await assert.rejects(rec.openSessionForEditing("2026-11-28", "session_B"), /being recorded/);
    const journalA = await rec.sessionJournal();
    const journalB = await rec.sessionJournal({ sessionDate: "2026-11-28", sessionUid: "session_B" });
    assert.ok(journalA && journalB && journalA !== journalB, "one journal per session");
    assert.equal(journalA.current().sessionUid, "session_A");
    assert.equal(journalB.current().sessionUid, "session_B");
    const res = await rec.stopRecording([{ bhajan_title: "Ganesha", start_seconds: 0 }]);

    const dirA = await sessionDir(root, "2026-11-21", "session_A");
    const dirB = await sessionDir(root, "2026-11-28", "session_B");
    assert.equal((await readJson(dirA, "daw-project.json")).from, "daw", "the DAW's file is in A");
    assert.ok(!dirB.map.has("daw-project.json"), "and not in the folder being recorded");
    assert.equal((await readJson(dirB, "project.json")).projectUid, "session_B", "B's manifest is in B");
    assert.equal((await readJson(dirA, "project.json")).projectUid, "session_A", "A's manifest is not replaced");
    assert.ok(dirB.map.has("2026-11-28_Audition_Markers.csv") && !dirA.map.has("2026-11-28_Audition_Markers.csv"));
    assert.deepEqual(rec.getOpenSession(), { sessionDate: "2026-11-21", sessionUid: "session_A" }, "Stop does not switch the DAW");

    // Opening the new recording switches the DAW to it.
    await rec.openSessionForEditing(res.sessionDate, res.sessionUid);
    assert.deepEqual(rec.getOpenSession(), { sessionDate: "2026-11-28", sessionUid: "session_B" });
    rec.setTestOpfsRoot(null);
  } finally {
    delete globalThis.LiveStreamSessionJournal;
  }
});

test("P1.2: Delete moves the session to Deleted/ (never erases it) and refuses the session being written", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  await rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "keep_me", sampleRate: SR, bitDepth: 16 });
  const { want1 } = await record(rec, 4000, 4000);
  await assert.rejects(rec.deleteVaultSession("2026-11-28", "keep_me"), /being recorded/);
  await rec.stopRecording([]);

  const res = await rec.deleteVaultSession("2026-11-28", "keep_me");
  assert.equal(res.movedTo, "Deleted/2026-11-28/keep_me");
  const base = await root.getDirectoryHandle("BhajanPlanner");
  const kept = await (await (await base.getDirectoryHandle("Deleted")).getDirectoryHandle("2026-11-28")).getDirectoryHandle("keep_me");
  assert.ok(Buffer.from(await readBytes(kept, "Ch1_Vocals_DRY.wav")).subarray(44).equals(want1), "the stems are kept whole");
  assert.equal((await rec.listVaultSessions()).length, 0);

  // A second session with the same name does not replace the first one in Deleted.
  await rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "keep_me", sampleRate: SR, bitDepth: 16 });
  await record(rec, 4000, 4000);
  await rec.stopRecording([]);
  assert.equal((await rec.deleteVaultSession("2026-11-28", "keep_me")).movedTo, "Deleted/2026-11-28/keep_me_2");
  rec.setTestOpfsRoot(null);
});

test("P1.7: a segment whose close fails is retried and nothing is lost", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  await rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "close_fails", sampleRate: SR, bitDepth: 16 });
  faults.closeFails.add("Ch2_Instruments_DRY.wav.parts/000001.part"); // CH2's first 30 s do not commit
  const { want1, want2 } = await record(rec, 600000, 10000);
  await settle(() => rec.getStats().writeErrorCount > 0);
  const res = await rec.stopRecording([]);
  assert.equal(res.lostAudioBytes, 0);
  assert.ok(res.writeErrorCount >= 1, "the failure is reported");
  const dir = await sessionDir(root, "2026-11-28", "close_fails");
  assert.ok(Buffer.from(await readBytes(dir, "Ch1_Vocals_DRY.wav")).subarray(44).equals(want1));
  assert.ok(Buffer.from(await readBytes(dir, "Ch2_Instruments_DRY.wav")).subarray(44).equals(want2), "CH2 has its first 30 s and stays aligned");
  rec.setTestOpfsRoot(null);
});

test("P1.7: a write that fails mid-segment keeps the audio in memory until the disk takes it", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  await rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "write_fails", sampleRate: SR, bitDepth: 16 });
  faults.writeFails.add("Ch1_Vocals_DRY.wav.parts/000002.part");
  const { want1, want2 } = await record(rec, 900000, 10000);
  await settle(() => rec.getStats().writeErrorCount > 0);
  const res = await rec.stopRecording([]);
  assert.equal(res.lostAudioBytes, 0);
  const dir = await sessionDir(root, "2026-11-28", "write_fails");
  const ch1 = Buffer.from(await readBytes(dir, "Ch1_Vocals_DRY.wav"));
  assert.equal(ch1.readUInt32LE(40), want1.length, "the header counts every byte");
  assert.ok(ch1.subarray(44).equals(want1));
  assert.ok(Buffer.from(await readBytes(dir, "Ch2_Instruments_DRY.wav")).subarray(44).equals(want2));
  rec.setTestOpfsRoot(null);
});

test("P1.7: parts are exactly 30 s, so a part lost in a crash becomes silence of exactly its length", async () => {
  const root = makeDir("opfs-root");
  const rec = freshRecorder();
  rec.setTestOpfsRoot(root);
  await rec.startRecording({ sessionDate: "2026-11-28", sessionUid: "crash", sampleRate: SR, bitDepth: 16 });
  const { want1 } = await record(rec, 3 * 240000 + 7000, 7000); // blocks that do not divide 30 s evenly
  const dir = await sessionDir(root, "2026-11-28", "crash");
  const parts = await dir.getDirectoryHandle("Ch1_Vocals_DRY.wav.parts");
  assert.ok(await settle(() => parts.map.has("000003.part") && parts.map.get("000003.part").ref.buf.byteLength > 0));
  for (const n of ["000001.part", "000002.part", "000003.part"]) {
    assert.equal(parts.map.get(n).ref.buf.byteLength, SEGMENT_BYTES, `${n} holds exactly 30 s`);
  }
  // The page dies; part 2 never reached the disk (its file is empty).
  parts.map.get("000002.part").ref.buf = new Uint8Array(0);
  const after = freshRecorder();
  after.setTestOpfsRoot(root);
  await after.listVaultSessions();
  const wav = Buffer.from(await readBytes(dir, "Ch1_Vocals_DRY.wav"));
  assert.equal(wav.length, 44 + 3 * SEGMENT_BYTES, "parts 1 and 3, with 30 s of silence for part 2");
  assert.ok(wav.subarray(44, 44 + SEGMENT_BYTES).equals(want1.subarray(0, SEGMENT_BYTES)));
  assert.ok(wav.subarray(44 + SEGMENT_BYTES, 44 + 2 * SEGMENT_BYTES).every((b) => b === 0));
  assert.ok(wav.subarray(44 + 2 * SEGMENT_BYTES).equals(want1.subarray(2 * SEGMENT_BYTES, 3 * SEGMENT_BYTES)), "part 3 stays in its place");
  rec.setTestOpfsRoot(null);
  after.setTestOpfsRoot(null);
});

test("P1.15: every project change bumps the revision; the DAW autosaves daw-project.json and compares revisions", () => {
  const Engine = require("../public/js/live-stream-daw-engine.js");
  const state = Engine.createInitialState();
  const r0 = Number(state.revision) || 0;
  Engine.pushUndo(state, "Edit 1");
  Engine.pushUndo(state, "Edit 2");
  assert.equal(state.revision, r0 + 2);
  Engine.undo(state);
  assert.equal(state.revision, r0 + 3, "undo is a change too");
  Engine.redo(state);
  assert.equal(state.revision, r0 + 4);
  // Capped undo stack + undo + edit: the length says "nothing changed", the revision does not.
  const len = state.undoStack.length;
  Engine.undo(state);
  Engine.pushUndo(state, "Edit 3");
  assert.equal(state.undoStack.length, len);
  assert.equal(state.revision, r0 + 6);

  const daw = dawSource();
  assert.ok(daw.includes("return projectRevision() !== savedRevision;"), "unsaved changes come from the revision");
  assert.ok(daw.includes("rec.saveArtifactFile(DAW_PROJECT_FILENAME"), "the autosave writes daw-project.json");
  assert.ok(/!== autosaveKey\) return false/.test(daw), "a pending autosave never goes into another session");
  assert.ok(daw.includes("await flushAutosave();"), "the open session's edits are saved before another opens");
});

test("P1.2 / P1.4 studio wiring: Delete asks in the page; a render only uploads as its own session's master", () => {
  const studio = studioSource();
  const daw = dawSource();
  assert.ok(!studio.includes("deleteVaultSession(d, uid)"), "a failed bridge start never deletes a session folder");
  assert.ok(studio.includes('$("lsVaultDeleteConfirm")') && studio.includes("may be the only copy"));
  assert.ok(studio.includes("Not while recording or live."));
  assert.ok(studio.includes("This final mix was rendered from the session of"), "Upload refuses another session's render");
  assert.ok(/if \(!file\) \{\s*customPublishFile = null;/.test(studio), "setReadyPublishFile(null) disarms Upload");
  assert.ok(daw.includes("disarmRender();") && daw.includes("setReadyPublishFile(null)"), "opening a session disarms the last render");
  assert.ok(/sessionUid: renderSession \? renderSession\.sessionUid : null/.test(daw), "the render carries its session");
});
