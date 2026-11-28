// Phase 8, end to end without a browser: a recorded session's stems are checked, the DAW mix is rendered
// through the mix engine and the streamed export, the quality gate passes, the master's upload is cut off
// and continued from the session journal, and the publish (the real server code, a test database and a
// fake R2 bucket) leaves SessionAudio + timestamps linked to that date's plan, with the bytes R2 holds equal
// to the file on the laptop.
/* global File, Response */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { setupTestDb } = require("./setup");

Object.assign(process.env, {
  CLOUDFLARE_R2_ACCOUNT_ID: "pipelinetest",
  CLOUDFLARE_R2_ACCESS_KEY_ID: "pipeline-access",
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: "pipeline-secret",
  CLOUDFLARE_R2_BUCKET_NAME: "pipeline-bucket",
  CLOUDFLARE_R2_PUBLIC_URL: "https://pub.pipeline.test"
});

const Dsp = require("../public/js/live-stream-dsp");
const WavUtils = require("../public/js/live-stream-wav-utils");
require("../public/js/live-stream-schema");
require("../public/js/live-stream-fx-core");
const Engine = require("../public/js/live-stream-daw-engine");
require("../public/js/live-stream-mixer");
const Mix = require("../public/js/live-stream-mix-engine");
const MasterStream = require("../public/js/live-stream-master-stream");
const J = require("../public/js/live-stream-session-journal");
const FS = require("../public/js/live-stream-finish-session");
const Markers = require("../public/js/live-stream-markers");
const Gate = require("../public/js/live-stream-quality-gate");
const Sinks = require("../public/js/live-stream-export-sinks");

const SR = 48000;
const DATE = "2026-12-05";
const MB = 1024 * 1024;

// A fake R2 bucket behind the real presign / multipart / publish code.
function fakeBucket() {
  const uploads = new Map();
  const objects = new Map();
  let n = 0;
  const client = {
    async send(cmd) {
      const kind = cmd.constructor.name;
      const input = cmd.input || {};
      if (kind === "CreateMultipartUploadCommand") {
        n += 1;
        const id = `pipeUpload${n}`;
        uploads.set(id, { key: input.Key, parts: new Map(), contentType: input.ContentType });
        return { UploadId: id };
      }
      if (kind === "CompleteMultipartUploadCommand") {
        const up = uploads.get(input.UploadId);
        if (!up) throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
        const parts = input.MultipartUpload.Parts;
        const chunks = parts.map((p) => {
          const got = up.parts.get(p.PartNumber);
          if (!got || got.etag !== p.ETag) throw new Error(`part ${p.PartNumber}: wrong ETag`);
          return got.bytes;
        });
        objects.set(up.key, Buffer.concat(chunks));
        uploads.delete(input.UploadId);
        return { ETag: "\"complete\"" };
      }
      if (kind === "AbortMultipartUploadCommand") {
        uploads.delete(input.UploadId);
        return {};
      }
      return {};
    }
  };
  return { client, uploads, objects };
}

function wavFile(name, samples) {
  const bytes = WavUtils.encodeStereoWavBuffer({ left: samples, sampleRate: SR, bitDepth: 24 });
  return new File([bytes], name, { type: "audio/wav" });
}

// Three bhajans of 20 s with 5 s gaps (the instruments stop; someone speaks on the vocal mic).
function sessionStems() {
  const lengths = [20, 20, 20];
  const n = Math.round((5 + 20 * 3 + 5 * 2 + 5) * SR);
  const ch1 = new Float32Array(n);
  const ch2 = new Float32Array(n);
  let x = 4242;
  const rnd = () => ((x = (x * 1103515245 + 12345) >>> 0) / 4294967296) - 0.5;
  const starts = [];
  let t = 5;
  lengths.forEach((len, b) => {
    starts.push(t);
    for (let i = Math.round(t * SR); i < Math.round((t + len) * SR); i++) {
      const s = i / SR;
      const swell = 0.6 + 0.4 * Math.sin(s * 0.9 + b);
      ch1[i] = 0.12 * swell * Math.sin(2 * Math.PI * (220 + 30 * b) * s) + 0.01 * rnd();
      ch2[i] = 0.1 * swell * (Math.sin(2 * Math.PI * 110 * s) + 0.4 * rnd());
    }
    t += len;
    if (b < lengths.length - 1) {
      for (let i = Math.round(t * SR); i < Math.round((t + 5) * SR); i++) ch1[i] = (Math.floor((i / SR) * 3) % 2 ? 0.04 : 0) * Math.sin(i * 0.02);
      t += 5;
    }
  });
  return { ch1, ch2, starts, n };
}

test("Finish Session: stems -> DAW render -> quality gate -> upload cut off and continued -> published and linked", async () => {
  await setupTestDb();
  const audioStorage = require("../services/audioStorageService");
  const r2 = require("../services/r2UploadService");
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SessionAudio = require("../models/SessionAudio");
  const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
  const bucket = fakeBucket();
  audioStorage.__setS3ClientForTest(bucket.client);

  const plan = [];
  for (const [i, [title, singer, deity]] of [["Ganesha Sharanam", "Asha", "Ganesha"], ["Govinda Hare", "Ravi", "Krishna"], ["Om Namah Shivaya", "Meera", "Shiva"]].entries()) {
    plan.push((await BhajanSubmission.create({ session_date: DATE, singer_name: singer, title, deity, list_order: i + 1 })).get({ plain: true }));
  }

  // The studio's requests: R2 routes answered by the real service code (as the controller does), the
  // presigned PUTs by the fake bucket. Part 2 fails until the connection "comes back".
  let networkDown = true;
  const puts = [];
  const answer = async (fn, body) => {
    try {
      return new Response(JSON.stringify(Object.assign({ success: true }, await fn(body))), { status: 200 });
    } catch (err) {
      return new Response(JSON.stringify({ success: false, error: err.message }), { status: err.status || 500 });
    }
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url), "http://studio.local");
    if (u.hostname.endsWith(".r2.cloudflarestorage.com")) {
      const uploadId = u.searchParams.get("uploadId");
      const partNumber = Number(u.searchParams.get("partNumber"));
      assert.ok(u.searchParams.get("X-Amz-Signature"), "presigned");
      if (networkDown && partNumber === 2) throw new TypeError("Failed to fetch");
      const bytes = Buffer.from(opts.body);
      puts.push(partNumber);
      const etag = `"${crypto.createHash("md5").update(bytes).digest("hex")}"`;
      bucket.uploads.get(uploadId).parts.set(partNumber, { bytes, etag });
      return new Response("", { status: 200, headers: { ETag: etag } });
    }
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (u.pathname.endsWith("/r2/presign")) return answer(r2.presignUpload, body);
    if (u.pathname.endsWith("/r2/upload-init")) return answer(r2.initUpload, body);
    if (u.pathname.endsWith("/r2/upload-complete")) return answer(r2.completeUpload, body);
    if (u.pathname.endsWith("/r2/upload-abort")) return answer(r2.abortUpload, body);
    if (u.pathname.endsWith("/r2/publish")) return answer((b) => r2.publishSessionAudio(b, { ip: "127.0.0.1" }), body);
    throw new Error(`unexpected request ${u.href}`);
  };

  try {
    // 1. Stop: the stems are checked against the bridge's fingerprints and the journal is started.
    const stems = sessionStems();
    const f1 = wavFile("Ch1_Vocals_DRY.wav", stems.ch1);
    const f2 = wavFile("Ch2_Instruments_DRY.wav", stems.ch2);
    const sha = async (file, h) => crypto.createHash("sha256").update(new Uint8Array(await file.slice(h.dataOffset, h.dataOffset + h.dataBytes).arrayBuffer())).digest("hex");
    const recorded = {
      ch1: await sha(f1, FS.parseWavHeader(new Uint8Array(await f1.slice(0, 100).arrayBuffer()), f1.size)),
      ch2: await sha(f2, FS.parseWavHeader(new Uint8Array(await f2.slice(0, 100).arrayBuffer()), f2.size))
    };
    const verification = await FS.verifyStems([{ role: "ch1", file: f1 }, { role: "ch2", file: f2 }], { hashPcm: sha, recorded, bitExact: true, source: "bridge" });
    assert.equal(verification.ok, true, verification.problems.join(" "));

    const disk = new Map();
    const store = J.createStore({ read: async () => disk.get("journal") || null, write: async (t) => { disk.set("journal", t); return true; } });
    await store.load({ sessionDate: DATE, sessionUid: "pipeline-s1" });
    await store.update((j, c) => J.recordStems(j, verification, c));
    await store.update((j, c) => J.recordConsole(j, { version: 2, vocal: {}, inst: {}, master: {} }, c));

    // 2. The DAW: the stems as two tracks, markers suggested from the gaps and the plan.
    const state = Engine.createInitialState();
    const dur = stems.n / SR;
    const src = Engine.addSource(state, { id: "src-1", name: `${DATE} Recording`, duration: dur, sampleRate: SR, hasTwoTracks: true });
    Engine.appendClip(state, { sourceId: src, label: "Rec", duration: dur });
    const sources = { [src]: { hasTwoTracks: true, ch1: [stems.ch1], ch2: [stems.ch2], stereo: null, duration: dur, sampleRate: SR } };
    const sug = Markers.suggestMarkers({ instruments: stems.ch2, vocals: stems.ch1, sampleRate: SR, durationSec: dur, plan, minBhajanSec: 10 });
    assert.equal(sug.markers.length, 3);
    sug.markers.forEach((m, i) => assert.ok(Math.abs(m.start_seconds - (stems.starts[i] - 0.5)) <= 1, `marker ${i} at ${m.start_seconds}`));
    Engine.setMarkers(state, sug.markers);
    assert.equal(Engine.confirmMarkers(state), 3);

    // 3. Render: mix engine -> streamed master (-16 LUFS, -1 dBTP) -> 24-bit WAV sink.
    const totalFrames = stems.n + SR;
    const env = { LiveStreamDsp: Dsp, LiveStreamWavUtils: WavUtils, LiveStreamQualityGate: Gate, File };
    let drops = null;
    const res = await MasterStream.renderMaster({
      makeRenderer: () => Mix.createMixRenderer({ state, sources, sampleRate: SR }),
      totalFrames,
      sampleRate: SR,
      targetLufs: -16,
      ceilingDb: -1,
      protectDynamics: true,
      openSink: async () => {
        const sink = await Sinks.openSink({ format: FS.formatById("wav_24"), sampleRate: SR, frames: totalFrames, writer: null, fileName: "final-master.wav" }, env);
        drops = Gate.createDropoutDetector(SR);
        return { write: (L, R) => { drops.push(L, R); return sink.write(L, R); }, close: () => sink.close(), abort: () => sink.abort() };
      },
      yieldFn: () => null
    });
    const master = res.sinkResult.file;
    assert.equal(master.size, 44 + totalFrames * 6);
    const masterBytes = Buffer.from(await master.arrayBuffer());
    const masterSha = crypto.createHash("sha256").update(masterBytes).digest("hex");

    // 4. The quality gate.
    const markerCheck = Markers.checkMarkers(Markers.fillEndTimes(state.markers, dur), { plan, durationSec: dur });
    const gate = Gate.evaluate({
      format: FS.formatById("wav_24"),
      targetLufs: -16,
      ceilingDb: -1,
      gainCapped: res.normMeta.gainCapped,
      master: { integratedLufs: res.finalMetrics.integratedLufs, truePeakDb: res.finalMetrics.truePeakDb, samplePeakDb: res.finalMetrics.samplePeakDb, durationSec: totalFrames / SR },
      lossless: res.sinkResult.lossless,
      expectedDurationSec: totalFrames / SR,
      dropouts: drops.result(),
      stems: { ok: verification.ok, bitExact: verification.bitExact, problems: verification.problems },
      markerCheck
    });
    assert.equal(gate.pass, true, gate.summary + " " + gate.checks.map((c) => `${c.id}:${c.status}:${c.detail}`).join(" | "));
    assert.ok(Math.abs(res.finalMetrics.integratedLufs + 16) < 1);
    await store.update((j, c) => J.recordRender(j, { file: master.name, format: { id: "wav_24", label: "WAV 24-bit" }, bytes: master.size, sha256: masterSha, durationSec: totalFrames / SR, gate }, c));

    // 5. Upload: cut off at part 2, then continued from the journal after "a reload" (a new store reads the file).
    const R2Up = require("../public/js/live-stream-r2-upload");
    const timestamps = Markers.fillEndTimes(state.markers, dur).map((m) => ({
      submission_id: m.submission_id,
      bhajan_title: m.bhajan_title,
      singer_name: m.singer_name,
      deity: m.deity,
      start_seconds: Math.floor(m.start_seconds),
      end_seconds: Math.ceil(m.end_seconds)
    }));
    const upload = (journalStore) => R2Up.uploadFileToR2AndPublish({
      file: master,
      sessionDate: DATE,
      sessionUid: "pipeline-s1",
      title: "Saturday bhajans",
      durationSeconds: Math.round(dur),
      timestamps,
      notifyDevotees: false,
      csrfToken: "t",
      journal: J.uploadAdapter(journalStore),
      checksumSha256: masterSha,
      stallLimitMs: 120,
      retryBaseMs: 1
    });
    await assert.rejects(upload(store), /paused with \d of 3 parts sent/);
    await store.flush();
    assert.equal(bucket.uploads.size, 1, "the unfinished upload is kept on R2");

    networkDown = false;
    const reloaded = J.createStore({ read: async () => disk.get("journal") || null, write: async (t) => { disk.set("journal", t); return true; } });
    const again = await reloaded.load({});
    assert.equal(J.status(again.journal).stage, "uploading");
    const sentBefore = puts.length;
    const out = await upload(reloaded);
    assert.deepEqual(puts.slice(sentBefore), [2], "only the part that failed was sent again");
    await reloaded.update((j, c) => J.recordPublish(j, { key: out.storageKey, url: out.audioUrl, audioId: out.audio.id, title: out.audio.title, timestampCount: out.timestampCount, linkedCount: out.linkedTimestampCount }, c));
    assert.equal(J.status(reloaded.current()).stage, "published");

    // 6. What R2 and the database now hold.
    const key = `recordings/${DATE}/pipeline-s1/final-master.wav`;
    assert.equal(out.storageKey, key);
    assert.ok(bucket.objects.get(key).equals(masterBytes), "R2 holds exactly the rendered file");
    const row = await SessionAudio.findOne({ where: { session_date: DATE }, raw: true });
    assert.equal(row.storage_key, key);
    assert.equal(row.file_size_bytes, master.size);
    assert.equal(row.audio_url, `https://pub.pipeline.test/${key}`);
    const ts = await SessionAudioTimestamp.findAll({ where: { session_audio_id: row.id }, order: [["order_index", "ASC"]], raw: true });
    assert.deepEqual(ts.map((t) => t.submission_id), plan.map((p) => p.id));
    assert.deepEqual(ts.map((t) => t.deity), ["Ganesha", "Krishna", "Shiva"]);
    ts.forEach((t, i) => {
      assert.ok(Math.abs(t.start_seconds - stems.starts[i]) <= 1.5, `start ${i}`);
      assert.ok(t.end_seconds > t.start_seconds && t.end_seconds <= stems.starts[i] + 20 + 2, `end ${i}: ${t.end_seconds}`);
    });
  } finally {
    globalThis.fetch = origFetch;
    audioStorage.__setS3ClientForTest(null);
  }
});
